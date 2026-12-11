/**
 * `/reconcile` 命令 —— 薄壳（读会话文件 → 归组去重 → 与 Pi footer 对账 → 输出文案）。
 *
 * 约定来源：
 * - 对账口径与去重规则：lib/reconcile.ts（只读模块，本文件不改它）
 * - 会话文件采集与父子关系：lib/sessions.ts
 * - 金额格式化：lib/money.ts（自适应精度；`lib/spend.ts` 的 `formatUsd` 固定两位小数）
 *
 * 【为什么需要这个命令】插件账本与 Pi footer 是两套口径下的同一笔钱。
 * 最大风险是子代理成本双算（子代理条目同时出现在父会话 transcript 与子会话文件里），
 * `/reconcile` 就是把两者摆在一起对账：插件算出多少、Pi footer 显示多少、差额多少。
 *
 * 【金额口径】一律「目录估算」（`cost.totalFromProvider=false`），不是供应商真实账单。
 *
 * 【安全】只读：不改会话文件、不写 `~/.pi/agent/` 下任何文件、不改模型、不阻断请求。
 */
import { dedupeReconcileEntries, reconcile, reconcileTotals, RECONCILE_TOLERANCE_USD, type ReconcileResult } from "../lib/reconcile.ts";
import { collectReconcileInputScoped, resolveSessionsDir } from "../lib/sessions.ts";
import { formatUsdAdaptive } from "../lib/money.ts";

/** 命令名（Pi 侧以 `/reconcile` 调用）。 */
export const RECONCILE_COMMAND_NAME = "reconcile";

/** 命令描述（出现在斜杠命令补全里）。 */
export const RECONCILE_COMMAND_DESCRIPTION = "与 Pi footer 对账会话花费（目录估算口径）";

/** 对账状态：`match` 一致 / `mismatch` 不一致 / `skipped` footer 值不可得，已跳过对账。 */
export type ReconcileStatus = "match" | "mismatch" | "skipped";

/** `/reconcile` 的报告。 */
export interface ReconcileCommandReport {
  /** 输出文案。 */
  text: string;
  /** 插件总额（USD，目录估算口径，对账合并 usage + compaction）。 */
  total: number;
  /** Pi footer 值；读不到时为 undefined。 */
  footerTotal?: number;
  /** 差额 = 插件总额 − footer 值；footer 不可得时为 undefined。 */
  delta?: number;
  /** 一致 / 不一致 / 已跳过。 */
  status: ReconcileStatus;
  /** 计入的条目数 / 被剔除的条目数（去重后）。 */
  countedEntries: number;
  droppedEntries: number;
  /** 会话目录（本次扫描的目录）。 */
  sessionsDir: string;
  /** 对账范围（本次只统计该 cwd 下的会话；未生效时为 undefined）。 */
  scopeCwd?: string;
  /** footer 值来源。 */
  footerSource: "explicit" | "env" | "unavailable";
}

/** 命令输入：环境变量 / 目录 / footer 值都可注入（测试用）。 */
export interface ReconcileCommandInput {
  /**
   * 项目工作目录（决定**对账范围**：只统计该 cwd 下的会话）。
   *
   * 【为什么】会话目录（默认 `~/.pi/agent/sessions`）下躺着**所有项目**的会话；
   * 不按 cwd 过滤时，真机实测把全机 61 个会话的钱算成了本项目的花费。
   * 留空表示不过滤（保持旧行为，便于回退排查）。
   */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 直接指定会话目录；缺省取 `PI_SPENDSCOPE_SESSIONS_DIR`，再缺省 `~/.pi/agent/sessions`。 */
  sessionsDir?: string;
  /** 直接注入 footer 值（优先于环境变量 `PI_SPENDSCOPE_FOOTER_TOTAL`）。 */
  footerTotal?: number;
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface ReconcileCommandContext {
  cwd: string;
  env?: Record<string, string | undefined>;
  ui: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}

/** 范围说明（让用户知道只算了当前目录的会话）。 */
function scopeLine(cwd: string): string {
  return `范围：仅统计当前目录的会话（cwd=${cwd}）`;
}

/** 口径说明（每个报告都要写清金额口径、对账合并口径与容差）。 */
function basisLine(tolerance: number): string {
  return `口径：目录估算（cost.totalFromProvider=false）；对账合并 usage+compaction；容差 ${formatUsdAdaptive(tolerance)}`;
}

/**
 * 生成「有 footer 值」时的文案。
 *
 * 【关键】一致 / 不一致的判定用**原始数值**（`Math.abs(delta) < tolerance`），
 * 绝不拿格式化后的字符串比较：真机实测 $0.0042 的账本在两位小数下
 * 插件总额与 footer 都被舍成 $0.00，看上去「一致（容差 $0.01 内）」——那是**假一致**
 * （容差 $0.01 比单会话金额还大 2 倍）。
 */
function renderMatched(result: ReconcileResult, scopeCwd?: string): string {
  // 原始数值比较（容差仍是 RECONCILE_TOLERANCE_USD，由 lib/reconcile.ts 传入）。
  const withinTolerance = Math.abs(result.delta) < result.tolerance;
  // 【为什么】浮点尾差（如 1e-9）会渲染成「$0.000000」，看着像有差额；
  // 小于 1e-6 的差额按 0 显示（判定仍用原始数值，不受影响）。
  const deltaDisplay = Math.abs(result.delta) < 1e-6 ? 0 : result.delta;
  const verdict = withinTolerance
    ? `一致（容差 ${formatUsdAdaptive(result.tolerance)} 内）`
    : `不一致（超出容差 ${formatUsdAdaptive(result.tolerance)}）`;
  return [
    "pi-spendscope · 对账（目录估算）",
    `插件总额：${formatUsdAdaptive(result.total)}（普通调用 ${formatUsdAdaptive(result.usageTotal)} + 压缩 ${formatUsdAdaptive(result.compactionTotal)}）`,
    `Pi footer 值：${formatUsdAdaptive(result.footerTotal)}`,
    `差额：${formatUsdAdaptive(deltaDisplay)} → ${verdict}`,
    ...(scopeCwd ? [scopeLine(scopeCwd)] : []),
    basisLine(result.tolerance),
  ].join("\n");
}

/** 生成「footer 值不可得」时的文案（显式说明跳过对账，不假装一致）。 */
function renderSkipped(
  total: number,
  usageTotal: number,
  compactionTotal: number,
  tolerance: number,
  scopeCwd?: string,
): string {
  return [
    "pi-spendscope · 对账（目录估算）",
    `插件总额：${formatUsdAdaptive(total)}（普通调用 ${formatUsdAdaptive(usageTotal)} + 压缩 ${formatUsdAdaptive(compactionTotal)}）`,
    "Pi footer 值：不可得",
    "差额：不可得 —— footer 值不可得，已跳过对账",
    ...(scopeCwd ? [scopeLine(scopeCwd)] : []),
    basisLine(tolerance),
  ].join("\n");
}

/**
 * 采集对账输入并算出报告。
 *
 * footer 值来源：显式注入 → 环境变量 `PI_SPENDSCOPE_FOOTER_TOTAL` → 都没有则
 * `footerTotal` 为 undefined，文案写「footer 值不可得，已跳过对账」。
 */
export function collectReconcileReport(input: ReconcileCommandInput): ReconcileCommandReport {
  const env = input.env ?? process.env;
  const sessionsDir = input.sessionsDir ?? resolveSessionsDir(env);
  // 【为什么】会话目录 ≠ 项目目录：会话目录下有**所有项目**的会话，
  // 不过滤会把全机的花费算成本项目的花费（真机 P0 缺陷）。
  const collected = collectReconcileInputScoped(sessionsDir, {
    env,
    footerTotal: input.footerTotal,
    cwd: input.cwd,
  });
  const scopeCwd = input.cwd ? input.cwd : undefined;

  if (collected.footerTotal === undefined) {
    const totals = reconcileTotals(collected.sessions);
    const outcome = dedupeReconcileEntries(collected.sessions);
    return {
      text: renderSkipped(
        totals.total,
        totals.usageTotal,
        totals.compactionTotal,
        RECONCILE_TOLERANCE_USD,
        scopeCwd,
      ),
      total: totals.total,
      footerTotal: undefined,
      delta: undefined,
      status: "skipped",
      countedEntries: outcome.kept.length,
      droppedEntries: outcome.dropped.length,
      sessionsDir,
      scopeCwd,
      footerSource: collected.footerSource,
    };
  }

  const result = reconcile(collected.sessions, collected.footerTotal);
  return {
    text: renderMatched(result, scopeCwd),
    total: result.total,
    footerTotal: result.footerTotal,
    delta: result.delta,
    status: result.status,
    countedEntries: result.countedEntries,
    droppedEntries: result.droppedEntries,
    sessionsDir,
    footerSource: collected.footerSource,
  };
}

/** 生成 `/reconcile` 的输出文案。 */
export function renderReconcileReport(input: ReconcileCommandInput): string {
  return collectReconcileReport(input).text;
}

/**
 * 执行 `/reconcile`：扫描会话文件 → 与 Pi footer 对账 → 通过 `ctx.ui.notify` 输出。
 *
 * 只读本地会话文件，不改模型、不改缓存参数、不阻断请求。
 */
export function runReconcileCommand(ctx: ReconcileCommandContext): string {
  let text: string;
  try {
    text = collectReconcileReport({ cwd: ctx.cwd, env: ctx.env }).text;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    text = [
      "pi-spendscope · 对账（目录估算）",
      "插件总额：不可得",
      "Pi footer 值：不可得",
      `差额：不可得 —— 对账失败：${reason}`,
      `口径：目录估算（cost.totalFromProvider=false）；对账合并 usage+compaction；容差 ${formatUsdAdaptive(RECONCILE_TOLERANCE_USD)}`,
    ].join("\n");
  }
  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }
  return text;
}
