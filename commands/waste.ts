/**
 * `/waste` 命令 —— 薄壳（读账本 → 归因 → 输出文案 + widget + 定点提醒）。
 *
 * 约定来源：
 * - 命令规划与输出形态：docs/04-设计方案.md §4（`/waste` 浪费归因清单、widget Top3）
 * - 报告构建 / 文案渲染 / 提醒节流：lib/waste.ts（纯函数）
 * - 账本读取：lib/ledger-store.ts（只读依赖）
 *
 * 本文件只做 IO 与 Pi 交互；所有计算都在 lib/waste.ts 的纯函数里，便于直接单测。
 */
import type { Finding } from "../lib/attribution.ts";
import type { SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  buildWasteReport,
  buildWasteReportFromEvents,
  createNotifyState,
  markNotified,
  renderWasteAlert,
  renderWasteReport,
  renderWasteWidget,
  shouldNotifyWaste,
  topWasteItems,
  type NotifyState,
  type WasteReport,
} from "../lib/waste.ts";

/** 命令名（Pi 侧以 `/waste` 调用）。 */
export const WASTE_COMMAND_NAME = "waste";

/** 命令描述（出现在斜杠命令补全里）。 */
export const WASTE_COMMAND_DESCRIPTION = "列出浪费归因 findings（含证据）与 Top3 浪费点";

/** widget 的 key（稳定 id，避免与其他扩展冲突）。 */
export const WASTE_WIDGET_KEY = "pi-spendscope-waste";

/** 汇总输入：路径、会话、事件都可注入（测试用）。 */
export interface WasteCommandInput {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 当前会话 id（优先只看本会话；本会话无记录时退回全账本）。 */
  sessionId?: string;
  /** 直接注入事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
  /** 直接注入 findings（测试用）；缺省则由事件推导。 */
  findings?: readonly Finding[];
}

/**
 * 提醒节流状态（模块级）：**同一 call site 只提醒一次**，
 * 避免用户反复跑 `/waste` 时被同一条发现刷屏。
 */
let notifyState: NotifyState = createNotifyState();

/** 重置提醒节流状态（测试用）。 */
export function resetWasteNotifyState(): void {
  notifyState = createNotifyState();
}

/** 事件选取：优先当前会话；本会话没有记录时退回全账本。 */
function selectEvents(
  events: readonly SpendEvent[],
  sessionId: string | undefined,
): readonly SpendEvent[] {
  if (typeof sessionId !== "string" || sessionId.length === 0) return events;
  const scoped = events.filter((event) => event.sessionId === sessionId);
  return scoped.length > 0 ? scoped : events;
}

/**
 * 读取账本并构建浪费归因报告。
 *
 * 读账本失败（文件损坏、权限问题等）时退化为空账本，返回友好空态而不是抛错。
 */
export function collectWasteReport(input: WasteCommandInput): WasteReport {
  let events: readonly SpendEvent[] = input.events ?? [];
  if (!input.events) {
    try {
      const file = resolveLedgerFile({ cwd: input.cwd, env: input.env });
      events = readSpendEvents(file);
    } catch {
      events = [];
    }
  }
  if (input.findings) {
    return buildWasteReport(input.findings);
  }
  return buildWasteReportFromEvents(selectEvents(events, input.sessionId));
}

/** 生成 `/waste` 的输出文案。 */
export function renderWasteReportText(input: WasteCommandInput): string {
  return renderWasteReport(collectWasteReport(input));
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface WasteCommandContext {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: {
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
    setWidget?: (key: string, lines: string[]) => void;
  };
}

/** 取当前会话 id；宿主抛错时退化为空串（此时不按会话过滤）。 */
function sessionIdOf(ctx: WasteCommandContext): string {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return "";
  }
}

/**
 * 执行 `/waste`：汇总后通过 `ctx.ui.notify` 输出报告，
 * 并把 Top3 浪费点写进 widget（`ctx.ui.setWidget`）。
 *
 * 定点提醒（prefix-drift 等）按 **call site 节流**：同一 call site 只提醒一次。
 *
 * 只读本地账本，不改模型、不改缓存参数、不阻断请求。
 */
export function runWasteCommand(ctx: WasteCommandContext): string {
  const report = collectWasteReport({
    cwd: ctx.cwd,
    sessionId: sessionIdOf(ctx),
  });
  const text = renderWasteReport(report);

  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }

  try {
    ctx.ui?.setWidget?.(WASTE_WIDGET_KEY, renderWasteWidget(report));
  } catch {
    // widget 不可用时静默忽略（命令输出仍可用）。
  }

  // 定点提醒：只对 Top3 里尚未提醒过的 call site 提醒一次。
  for (const item of topWasteItems(report, 3)) {
    if (!shouldNotifyWaste(notifyState, item)) continue;
    try {
      ctx.ui?.notify?.(renderWasteAlert(item), "warning");
    } catch {
      // UI 不可用时静默忽略。
    }
    notifyState = markNotified(notifyState, item);
  }

  return text;
}
