/**
 * `/spend` 命令 —— 薄壳（读账本 → 汇总 → 输出文案）。
 *
 * 约定来源：
 * - 命令规划与输出形态：docs/04-设计方案.md §4（`/spend` 今日/本周/本月支出）
 * - 汇总与格式化口径：lib/spend.ts（纯函数）
 * - 账本读取：lib/ledger-store.ts
 *
 * 本文件只做 IO 与 Pi 交互；所有计算都在 lib/spend.ts 的纯函数里，便于直接单测。
 */
import type { SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import { formatUsdAdaptive } from "../lib/money.ts";
import { buildSpendReport, COST_BASIS_LABEL, type SpendReport } from "../lib/spend.ts";

/** 命令名（Pi 侧以 `/spend` 调用）。 */
export const SPEND_COMMAND_NAME = "spend";

/** 命令描述（出现在斜杠命令补全里）。 */
export const SPEND_COMMAND_DESCRIPTION = "显示今日与本会话花费（目录估算口径）";

/** 汇总输入：路径、会话、时间都可注入（测试用）。 */
export interface SpendCommandInput {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 当前会话 id（用于「本会话花费」）。 */
  sessionId: string;
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  /** 直接注入事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
}

/**
 * 读取账本并汇总今日 / 本会话花费。
 *
 * 读账本失败（文件损坏、权限问题等）时退化为空账本，返回友好空态而不是抛错。
 */
export function collectSpendReport(input: SpendCommandInput): SpendReport {
  let events: readonly SpendEvent[] = input.events ?? [];
  if (!input.events) {
    try {
      const file = resolveLedgerFile({ cwd: input.cwd, env: input.env });
      events = readSpendEvents(file);
    } catch {
      events = [];
    }
  }
  return buildSpendReport(events, { today: input.today, sessionId: input.sessionId });
}

/**
 * 生成 `/spend` 的输出文案。
 *
 * 【为什么命令层自己渲染】`lib/spend.ts` 是只读模块，它的 `formatSpendReport`
 * 用固定两位小数的 `formatUsd` 渲染金额：真机实测 $0.0042 的账本会整屏显示 $0.00（P0-2）。
 * 这里按同样的行结构自己渲染一遍，只把金额换成**自适应精度**
 * （`lib/money.ts` 的 `formatUsdAdaptive`），口径措辞（「目录估算」）保持不变。
 */
export function renderSpendReport(input: SpendCommandInput): string {
  return renderSpendText(collectSpendReport(input));
}

/** `/spend` 的文案（与 lib/spend.ts 的行结构一致，金额改自适应精度）。 */
function renderSpendText(report: SpendReport): string {
  const lines: string[] = [`pi-spendscope · 花费（${COST_BASIS_LABEL}）`];

  if (report.hasTodayData) {
    lines.push(
      `今日总额：${formatUsdAdaptive(report.todayTotal)}（${report.todayCallCount} 次调用）`,
    );
  } else {
    lines.push("今天还没有花钱记录。");
  }

  if (report.todayCompactionCount > 0) {
    lines.push(
      `今日压缩（单列，不计入总额）：${formatUsdAdaptive(report.todayCompactionTotal)}（${report.todayCompactionCount} 次）`,
    );
  }

  if (report.sessionCallCount > 0 || report.sessionCompactionCount > 0) {
    lines.push(
      `本会话总额：${formatUsdAdaptive(report.sessionTotal)}（${report.sessionCallCount} 次调用）`,
    );
  }

  if (report.sessionCompactionCount > 0) {
    lines.push(
      `本会话压缩（单列，不计入总额）：${formatUsdAdaptive(report.sessionCompactionTotal)}（${report.sessionCompactionCount} 次）`,
    );
  }

  return lines.join("\n");
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface SpendCommandContext {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}

/** 取当前会话 id；宿主抛错时退化为空串（此时不统计本会话）。 */
function sessionIdOf(ctx: SpendCommandContext): string {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return "";
  }
}

/**
 * 执行 `/spend`：汇总后通过 `ctx.ui.notify` 输出，同时返回文案（便于测试与二次渲染）。
 *
 * 只读本地账本，不改模型、不改缓存参数、不阻断请求。
 */
export function runSpendCommand(ctx: SpendCommandContext): string {
  const text = renderSpendReport({ cwd: ctx.cwd, sessionId: sessionIdOf(ctx) });
  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }
  return text;
}
