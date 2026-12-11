/**
 * `/export` 命令 —— 把本地账本导出为 Markdown / CSV / HTML 三份报告文件。
 *
 * 约定来源：
 * - 命令规划与输出形态：docs/04-设计方案.md §4（`/export` 报告导出入口）
 * - 三格式渲染与**脱敏**（唯一实现）：lib/report.ts（只读依赖）
 * - 花费汇总（今日 / 本会话）：lib/spend.ts（只读依赖）
 * - 浪费归因 findings 与节省额三档：lib/waste.ts（只读依赖）
 * - 账本读取：lib/ledger-store.ts（只读依赖）
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：AGENTS.md、docs/02 §6
 *
 * 【安全】
 * - 导出内容一律经 lib/report.ts 的 `sanitizeValue` 脱敏（疑似凭证 → `***`），
 *   本命令**不另写第二套脱敏规则**；
 * - 导出内容不含捕获片段（`prefixSnippet`），也不含任何请求明文；
 *   账本默认 hash 模式下本就没有明文（docs/04 §7）。
 *
 * 【输出目录】优先级：命令行参数 `/export [dir]` > 环境变量 `PI_SPENDSCOPE_EXPORT_DIR`
 * > 默认 `<cwd>/.pi/spendscope/exports/`（目录不存在则递归创建）。
 *
 * 本文件只做 IO 与 Pi 交互；渲染与脱敏全在 lib/report.ts 的纯函数里，便于直接单测。
 */
import path from "node:path";

import { aggregate, type SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import { formatUsdAdaptive } from "../lib/money.ts";
import { buildReportData, exportReport, type SpendReportData } from "../lib/report.ts";
import { COST_BASIS_LABEL, buildSpendReport, type SpendReport } from "../lib/spend.ts";
import { buildWasteReport, findingsFromLedgerEvents } from "../lib/waste.ts";

/** 命令名（Pi 侧以 `/export` 调用）。 */
export const EXPORT_COMMAND_NAME = "export";

/** 命令描述（出现在斜杠命令补全里）。 */
export const EXPORT_COMMAND_DESCRIPTION =
  "导出报告为 Markdown / CSV / HTML 三份文件（目录估算口径，内容已脱敏）";

/** 输出目录覆盖环境变量。 */
export const EXPORT_DIR_ENV = "PI_SPENDSCOPE_EXPORT_DIR";

/** 默认输出目录（相对项目工作目录）。 */
export const EXPORT_DIR_SEGMENTS = [".pi", "spendscope", "exports"] as const;

/** 默认文件名前缀（产出 `<baseName>.md` / `.csv` / `.html`）。 */
export const EXPORT_BASE_NAME = "spendscope-report";

/** 命令参数解析结果。 */
export interface ParsedExportArgs {
  /** 要导出的目录（缺省 = 默认目录 / 环境变量覆盖）。 */
  dir?: string;
  /** 非法参数的友好提示（存在时表示参数无法解析，不导出）。 */
  error?: string;
}

/**
 * 解析 `/export` 参数。
 *
 * - 空参数 → 使用默认目录；
 * - 恰好一个目录参数 → 用它；
 * - 多个参数或以 `-` 开头的参数 → 友好提示（不抛错、不导出）。
 */
export function parseExportArgs(args: string | undefined): ParsedExportArgs {
  const raw = typeof args === "string" ? args.trim() : "";
  if (raw.length === 0) return {};

  const tokens = raw.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length > 1) {
    return { error: "只能指定一个输出目录。用法：/export [目录]，例如 /export ./reports。" };
  }
  const dir = tokens[0];
  if (dir.startsWith("-")) {
    return { error: `未知参数「${dir}」。用法：/export [目录]，例如 /export ./reports。` };
  }
  return { dir };
}

/** 输出目录解析参数。 */
export interface ExportDirOptions {
  /** 项目工作目录（相对路径以此为基准解析）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 显式指定的目录（优先于环境变量）。 */
  dir?: string;
}

/**
 * 解析输出目录（绝对路径）。
 *
 * 优先级：显式目录 > `PI_SPENDSCOPE_EXPORT_DIR` > `<cwd>/.pi/spendscope/exports`。
 */
export function resolveExportDir(options: ExportDirOptions): string {
  const env = options.env ?? process.env;
  const override =
    typeof options.dir === "string" && options.dir.trim().length > 0
      ? options.dir.trim()
      : env[EXPORT_DIR_ENV];
  if (typeof override === "string" && override.trim().length > 0) {
    return path.resolve(options.cwd, override.trim());
  }
  return path.resolve(options.cwd, ...EXPORT_DIR_SEGMENTS);
}

/** 导出数据收集的输入（全部可注入，便于单测）。 */
export interface ExportDataInput {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 当前会话 id（用于「本会话花费」）。 */
  sessionId?: string;
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  /** 直接注入事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
}

/** 收集到的一次导出所需数据。 */
export interface ExportData {
  /** 三格式共用的报告数据。 */
  data: SpendReportData;
  /** 花费汇总（无事件时为 undefined → 空表）。 */
  spend?: SpendReport;
  /** 账本 usage 桶总额（USD，目录估算；无事件时为 undefined → 空表）。 */
  totalUsd?: number;
  /** 确定节省额（USD，目录估算）。 */
  confirmedUsd: number;
  /** potential 节省额（USD，目录估算；**不可引用**）。 */
  potentialUsd: number;
  /** 账本里是否有任何事件。 */
  hasData: boolean;
}

/**
 * 读账本并组装导出数据（纯读；账本读失败退化为空账本）。
 *
 * 账本无任何事件时**不给** spend / totalUsd → 导出的是空表（友好空态），不是全 0 的假数据。
 */
export function collectExportData(input: ExportDataInput): ExportData {
  const env = input.env ?? process.env;
  let events: readonly SpendEvent[] = input.events ?? [];
  if (!input.events) {
    try {
      events = readSpendEvents(resolveLedgerFile({ cwd: input.cwd, env }));
    } catch {
      events = [];
    }
  }

  const hasData = events.length > 0;
  const findings = findingsFromLedgerEvents(events);
  const waste = buildWasteReport(findings);
  const usageTotal = aggregate(events).usage.totalCost;

  const spend = hasData
    ? buildSpendReport(events, { today: input.today, sessionId: input.sessionId })
    : undefined;

  const notes: string[] = [];
  if (!hasData) {
    notes.push("账本里还没有记录：本次导出为空报告。");
  }

  // 压缩条目（只读展示，不参与任何金额汇总）。
  const compactionEntries = events
    .filter((event) => event.kind === "compaction")
    .map((event) => ({
      timestamp: event.ts,
      provider: event.provider,
      model: event.model,
      modelUnknown: event.modelUnknown === true,
      amountUsd: event.cost.total,
    }));

  const data = buildReportData({
    spend,
    findings,
    compactionEntries,
    // 空账本时不给节省额（避免导出「$0.00 的节省额」这种看着像有数据的假象）。
    savings: hasData
      ? { confirmedUsd: waste.confirmedUsd, potentialUsd: waste.potentialUsd }
      : undefined,
    totalUsd: hasData ? usageTotal : undefined,
    notes,
  });

  return {
    data,
    spend,
    totalUsd: hasData ? usageTotal : undefined,
    confirmedUsd: waste.confirmedUsd,
    potentialUsd: waste.potentialUsd,
    hasData,
  };
}

/** 回显文案所需的摘要数据。 */
export interface ExportSummary {
  /** Markdown 文件绝对路径。 */
  mdPath: string;
  /** CSV 文件绝对路径。 */
  csvPath: string;
  /** HTML 文件绝对路径。 */
  htmlPath: string;
  /** 花费汇总（无数据时 undefined）。 */
  spend?: SpendReport;
  /** 账本 usage 桶总额（无数据时 undefined）。 */
  totalUsd?: number;
  /** 确定节省额。 */
  confirmedUsd: number;
  /** potential 节省额（不可引用）。 */
  potentialUsd: number;
  /** 账本里是否有任何事件。 */
  hasData: boolean;
}

/**
 * 生成 `/export` 的回显文案：三个文件路径 + 金额摘要。
 *
 * 金额一律标「目录估算」口径；potential 额标注「不可引用」。
 * 金额用**自适应精度**（`lib/money.ts`）：真机实测 $0.0042 的账本
 * 固定两位小数会显示成 $0.00（P0-2）。
 */
export function renderExportText(summary: ExportSummary): string {
  const lines: string[] = [`pi-spendscope · 导出完成（${COST_BASIS_LABEL}）`];
  lines.push(`Markdown：${summary.mdPath}`);
  lines.push(`CSV：${summary.csvPath}`);
  lines.push(`HTML：${summary.htmlPath}`);

  const today = summary.spend === undefined ? "$0.00" : formatUsdAdaptive(summary.spend.todayTotal);
  const session = summary.spend === undefined ? "$0.00" : formatUsdAdaptive(summary.spend.sessionTotal);
  const total = summary.totalUsd === undefined ? "$0.00" : formatUsdAdaptive(summary.totalUsd);
  lines.push(
    `金额摘要（${COST_BASIS_LABEL}）：今日 ${today} · 本会话 ${session} · 总量 ${total} · ` +
      `确定节省额 ${formatUsdAdaptive(summary.confirmedUsd)} · potential（不可引用）${formatUsdAdaptive(summary.potentialUsd)}`,
  );

  if (!summary.hasData) {
    lines.push("提示：账本里还没有记录，本次导出的是空报告（花费与浪费点均为空）。");
  }
  return lines.join("\n");
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface ExportCommandContext {
  /** 项目工作目录（决定账本位置与默认输出目录）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 斜杠命令参数（可选：输出目录）。 */
  args?: string;
  /** 当前会话 id（用于「本会话花费」）。 */
  sessionManager?: { getSessionId?(): string };
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  /** 直接注入事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
  /** 文件名前缀（缺省 `spendscope-report`）。 */
  baseName?: string;
  ui?: { notify?(message: string, type?: string): void };
}

/** 一次导出的结果。 */
export interface ExportCommandResult {
  /** 是否成功导出（参数非法时为 false）。 */
  ok: boolean;
  /** 回显文案（成功 / 失败都有）。 */
  text: string;
  /** Markdown 文件路径（成功时）。 */
  mdPath?: string;
  /** CSV 文件路径（成功时）。 */
  csvPath?: string;
  /** HTML 文件路径（成功时）。 */
  htmlPath?: string;
  /** 写盘用的报告数据（成功时）。 */
  data?: SpendReportData;
  /** 参数错误说明（失败时）。 */
  error?: string;
}

/** 取当前会话 id；宿主抛错或未提供时退化为空串。 */
function sessionIdOf(ctx: ExportCommandContext): string {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

/**
 * 执行 `/export`：读账本 → 组装报告数据 → 写出 md/csv/html 三份文件 → 回显路径。
 *
 * 非法参数只给友好提示（不抛错、不写盘）。
 */
export function runExport(ctx: ExportCommandContext): ExportCommandResult {
  const env = ctx.env ?? process.env;
  const parsed = parseExportArgs(ctx.args);
  if (parsed.error !== undefined) {
    const text = `pi-spendscope：${parsed.error}`;
    try {
      ctx.ui?.notify?.(text, "warning");
    } catch {
      // UI 不可用时静默忽略（返回值仍带完整文案）。
    }
    return { ok: false, text, error: parsed.error };
  }

  const outDir = resolveExportDir({ cwd: ctx.cwd, env, dir: parsed.dir });
  const collected = collectExportData({
    cwd: ctx.cwd,
    env,
    sessionId: sessionIdOf(ctx),
    today: ctx.today,
    events: ctx.events,
  });

  const exported = exportReport(collected.data, {
    format: "md",
    outDir,
    baseName: ctx.baseName ?? EXPORT_BASE_NAME,
  });

  const text = renderExportText({
    mdPath: exported.mdPath ?? path.join(outDir, `${ctx.baseName ?? EXPORT_BASE_NAME}.md`),
    csvPath: exported.csvPath ?? path.join(outDir, `${ctx.baseName ?? EXPORT_BASE_NAME}.csv`),
    htmlPath: exported.htmlPath ?? path.join(outDir, `${ctx.baseName ?? EXPORT_BASE_NAME}.html`),
    spend: collected.spend,
    totalUsd: collected.totalUsd,
    confirmedUsd: collected.confirmedUsd,
    potentialUsd: collected.potentialUsd,
    hasData: collected.hasData,
  });

  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }

  return {
    ok: true,
    text,
    mdPath: exported.mdPath,
    csvPath: exported.csvPath,
    htmlPath: exported.htmlPath,
    data: collected.data,
  };
}

/**
 * 执行 `/export` 并返回回显文案（与其它命令薄壳的返回形态一致）。
 *
 * 只读本地账本，不改模型、不改缓存参数、不阻断请求。
 */
export function runExportCommand(ctx: ExportCommandContext): string {
  return runExport(ctx).text;
}
