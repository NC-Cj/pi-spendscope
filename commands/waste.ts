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
import { formatUsdAdaptive } from "../lib/money.ts";
import { formatModelLabel } from "../lib/report.ts";
import {
  buildWasteReport,
  buildWasteReportFromEvents,
  createNotifyState,
  COST_BASIS_LABEL,
  FINDING_TYPE_LABELS,
  markNotified,
  shouldNotifyWaste,
  topWasteItems,
  WASTE_WIDGET_TITLE,
  type NotifyState,
  type WasteItem,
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

/**
 * 收集压缩条目（provider / model 未知时展示「模型未知」）。
 *
 * 读账本失败时返回空列表；只影响展示，不参与任何金额汇总。
 */
export function collectCompactionEntries(
  input: WasteCommandInput,
): readonly SpendEvent[] {
  let events: readonly SpendEvent[] = input.events ?? [];
  if (!input.events) {
    try {
      const file = resolveLedgerFile({ cwd: input.cwd, env: input.env });
      events = readSpendEvents(file);
    } catch {
      events = [];
    }
  }
  return selectEvents(events, input.sessionId).filter(
    (event) => event.kind === "compaction",
  );
}

/**
 * 生成 `/waste` 的输出文案。
 *
 * 【为什么命令层自己渲染】`lib/waste.ts` 归 T-027 所有（本次只读），
 * 它的渲染器用固定两位小数的 `formatUsd`：真机实测 $0.0042 的浪费影响会显示成 $0.00（P0-2）。
 * 这里按同样的行结构自己渲染一遍，只把金额换成**自适应精度**
 * （`lib/money.ts` 的 `formatUsdAdaptive`），口径措辞（「目录估算」）保持不变。
 */
export function renderWasteReportText(input: WasteCommandInput): string {
  return buildWasteText(input, collectWasteReport(input));
}

/** 组装 `/waste` 完整文案（findings 清单 + 压缩成本行）。 */
function buildWasteText(input: WasteCommandInput, report: WasteReport): string {
  const lines = renderWasteText(report);
  const compactionEvents = collectCompactionEntries(input);
  if (compactionEvents.length > 0) {
    const total = compactionEvents.reduce((sum, event) => sum + event.cost.total, 0);
    lines.push(
      `压缩成本（单列，不计入上面的总额）：${formatUsdAdaptive(total)} · ${
        compactionEvents.length
      } 次（${COST_BASIS_LABEL}）`,
    );
    for (const event of compactionEvents) {
      lines.push(
        `   · ${event.ts ?? "—"} · ${formatModelLabel(event)} · ${formatUsdAdaptive(
          event.cost.total,
        )}`,
      );
    }
  }
  return lines.join("\n");
}

/** 字节偏移文案（无偏移的 finding 类型写「不适用」）。 */
function byteOffsetText(item: WasteItem): string {
  return item.evidence.byteOffset === undefined ? "不适用" : String(item.evidence.byteOffset);
}

/** `/waste` 的文案（与 lib/waste.ts 的行结构一致，金额改自适应精度）。 */
function renderWasteText(report: WasteReport): string[] {
  const lines: string[] = [`pi-spendscope · 浪费归因（${COST_BASIS_LABEL}）`];

  lines.push(
    `受影响金额合计：${formatUsdAdaptive(report.totalUsd)} · 确定节省额：${formatUsdAdaptive(report.confirmedUsd)} · potential（不可引用）：${formatUsdAdaptive(report.potentialUsd)}`,
  );

  if (!report.hasData || report.items.length === 0) {
    lines.push("还没有可归因的浪费记录：账本里没有足够的请求证据（开启请求捕获后可看到前缀漂移等归因）。");
    return lines;
  }

  lines.push(`共 ${report.items.length} 条 finding（按金额影响降序）：`);
  report.items.forEach((item, index) => {
    const label = FINDING_TYPE_LABELS[item.type] ?? item.type;
    lines.push(`${index + 1}. [${item.type} · ${label}] call site: ${item.callSite}`);
    lines.push(
      `   字节偏移: ${byteOffsetText(item)} · 时间: ${item.evidence.timestamp}`,
    );
    lines.push(
      `   金额影响: ${formatUsdAdaptive(item.costImpactUsd)} · 置信: ${item.evidence.confidence} · provider/model: ${item.evidence.provider}/${item.evidence.model}`,
    );
    lines.push(`   证据: ${item.evidence.detail}`);
    if (item.doNotQuote) {
      lines.push("   备注: potential 类，金额不可直接引用（依赖假设）。");
    }
  });
  return lines;
}

/** widget 内容（Top3 浪费点；金额改自适应精度）。 */
function renderWasteWidgetText(report: WasteReport): string[] {
  const lines: string[] = [WASTE_WIDGET_TITLE];
  const top = topWasteItems(report, 3);
  if (top.length === 0) {
    lines.push("暂无浪费归因（账本里还没有可归因的请求）。");
    return lines;
  }
  top.forEach((item, index) => {
    const label = FINDING_TYPE_LABELS[item.type] ?? item.type;
    const offset =
      item.evidence.byteOffset === undefined ? "" : ` · 偏移 ${item.evidence.byteOffset}B`;
    lines.push(
      `${index + 1}. ${label} · ${item.callSite}${offset} · ${formatUsdAdaptive(item.costImpactUsd)}`,
    );
  });
  lines.push(
    `受影响合计 ${formatUsdAdaptive(report.totalUsd)} · 确定节省额 ${formatUsdAdaptive(report.confirmedUsd)}`,
  );
  return lines;
}

/** 定点提醒文案（金额改自适应精度；potential 类不引用金额）。 */
function renderWasteAlertText(item: WasteItem): string {
  const label = FINDING_TYPE_LABELS[item.type] ?? item.type;
  const offset =
    item.evidence.byteOffset === undefined ? "" : ` · 偏移 ${item.evidence.byteOffset}B`;
  if (item.doNotQuote) {
    return `pi-spendscope: 浪费提醒 · ${label} @ ${item.callSite}${offset}（金额不可引用 · ${COST_BASIS_LABEL}）`;
  }
  return `pi-spendscope: 浪费提醒 · ${label} @ ${item.callSite}${offset} · 金额影响 ${formatUsdAdaptive(item.costImpactUsd)}（${COST_BASIS_LABEL}）`;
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
  const input = {
    cwd: ctx.cwd,
    sessionId: sessionIdOf(ctx),
  };
  const report = collectWasteReport(input);
  const text = buildWasteText(input, report);

  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }

  try {
    ctx.ui?.setWidget?.(WASTE_WIDGET_KEY, renderWasteWidgetText(report));
  } catch {
    // widget 不可用时静默忽略（命令输出仍可用）。
  }

  // 定点提醒：只对 Top3 里尚未提醒过的 call site 提醒一次。
  for (const item of topWasteItems(report, 3)) {
    if (!shouldNotifyWaste(notifyState, item)) continue;
    try {
      ctx.ui?.notify?.(renderWasteAlertText(item), "warning");
    } catch {
      // UI 不可用时静默忽略。
    }
    notifyState = markNotified(notifyState, item);
  }

  return text;
}
