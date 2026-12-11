/**
 * 浪费归因展示层 —— 纯函数（报告构建 / 文案渲染 / widget / 提醒节流）。
 *
 * 约定来源：
 * - finding 类型与证据结构：lib/attribution.ts（只读依赖）
 * - 节省额三档与「同一 call site 多项节省按乘性复合」：lib/attribution.ts 的 summarizeFindings
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6、AGENTS.md
 * - `/waste` 输出形态（类型 / 证据 / 影响金额 / 置信档）：docs/04-设计方案.md §4
 * - 金额格式化（固定两位小数）：lib/spend.ts（只读依赖）
 *
 * 本模块**不做任何 IO**：账本事件 → findings 的推导（findingsFromLedgerEvents）
 * 也在本文件内以纯函数实现（不读文件、不联网），因此可在无 Pi 环境下直接单测。
 */
import {
  analyzeFindings,
  roundUsd,
  summarizeFindings,
  type AttributionRequest,
  type CacheTtlTable,
  type Confidence,
  type Finding,
  type FindingType,
} from "./attribution.ts";
import type { SpendEvent } from "./ledger.ts";
import { COST_BASIS_LABEL } from "./spend.ts";
import { formatUsdAdaptive } from "./money.ts";

/** 金额口径标注（「目录估算」）；与 lib/spend.ts 同源。 */
export { COST_BASIS_LABEL };

/** finding 类型的中文标签（文案可读性；类型本身保持英文原值便于与 id 对照）。 */
export const FINDING_TYPE_LABELS: Record<FindingType, string> = {
  "prefix-drift": "前缀漂移",
  "cold-start": "冷启动",
  "model-switch": "模型切换",
  "idle-over-ttl": "空闲超 TTL",
  "cache-disabled": "缓存未启用",
  "batch-candidate": "批处理候选",
};

/** 单条 finding 的证据（结构化，便于文案与测试逐字段核对）。 */
export interface WasteEvidence {
  /** 归组键（同一 call site 的多项节省按乘性复合）。 */
  callSite: string;
  /** 分叉字节偏移；只有 prefix-drift 有值，其余类型为 undefined。 */
  byteOffset?: number;
  /** 请求时间（ISO 字符串）。 */
  timestamp: string;
  /** 金额影响（USD，目录估算口径）。 */
  costImpactUsd: number;
  /** provider。 */
  provider: string;
  /** model。 */
  model: string;
  /** 置信档（high / medium / low）。 */
  confidence: Confidence;
  /** 人类可读的证据说明（为什么判定为这条 finding）。 */
  detail: string;
}

/** 报告里的一条浪费点。 */
export interface WasteItem {
  /** finding id（`类型#callSite#时间`），可供后续 `--explain <id>` 引用。 */
  id: string;
  /** 归组键。 */
  callSite: string;
  /** finding 类型。 */
  type: FindingType;
  /** 金额影响（USD，目录估算口径）。 */
  costImpactUsd: number;
  /** 结构化证据。 */
  evidence: WasteEvidence;
  /** 是否 potential 类（依赖假设，不可直接引用金额）。 */
  potential: boolean;
  /** 是否禁止引用金额（potential 类恒为 true）。 */
  doNotQuote: boolean;
}

/** 浪费归因报告。 */
export interface WasteReport {
  /** 受影响金额合计（所有 finding 的 costImpactUsd 之和；目录估算口径）。 */
  totalUsd: number;
  /** 确定节省额（同一 call site 乘性复合后的确定节省；目录估算口径）。 */
  confirmedUsd: number;
  /** potential 类金额（do-not-quote：不可直接引用）。 */
  potentialUsd: number;
  /** 逐条浪费点（按金额影响降序）。 */
  items: WasteItem[];
  currency: "USD";
  costBasis: "catalog-estimate";
  /** 是否存在任何 finding（空态判定）。 */
  hasData: boolean;
}

/** 证据说明（按 finding 类型给出「为什么」的依据）。 */
function evidenceDetail(finding: Finding): string {
  const evidence = finding.evidence;
  switch (evidence.kind) {
    case "prefix-drift": {
      // T-027：证据按漂移子类型区分「稳定前缀真缩短」「请求被改写」与旧口径，
      // 避免把真机上的累积式追加（不是漂移）说成漂移。
      if (evidence.driftKind === "shortened") {
        const previous = evidence.previousStablePrefixBytes
          ?? evidence.stablePrefixBytes + (evidence.stablePrefixDropBytes ?? 0);
        const ratioText = evidence.stablePrefixDropRatio === undefined
          ? ""
          : `，下降比例 ${(evidence.stablePrefixDropRatio * 100).toFixed(1)}%`;
        return `稳定前缀从 ${previous} 字节缩短到 ${evidence.stablePrefixBytes} 字节（下降 ${evidence.stablePrefixDropBytes ?? 0} 字节${ratioText}）`;
      }
      if (evidence.driftKind === "rewrite") {
        return `请求被改写（不是追加）：公共前缀 ${evidence.prefixBytes} 字节落在上一请求末尾之前`;
      }
      return `公共前缀 ${evidence.prefixBytes} 字节 < 稳定前缀 ${evidence.stablePrefixBytes} 字节，分叉点命中易变内容（${evidence.volatileReason}）`;
    }
    case "cold-start":
      return `该 call site 在窗口内首次出现（窗口内历史请求数 ${evidence.priorRequestCount}）`;
    case "model-switch":
      return `模型切换：${evidence.fromModel} → ${evidence.toModel}（provider ${evidence.fromProvider} → ${evidence.toProvider}），缓存不跨模型`;
    case "idle-over-ttl":
      return `距同 call site 上次请求空闲 ${evidence.idleMs}ms > TTL ${evidence.ttlMs}ms（档位 ${evidence.ttlTier}）`;
    case "cache-disabled":
      return "provider 支持缓存，但本次请求未启用缓存";
    case "batch-candidate":
      return `机会类型 ${evidence.strategy}；依赖假设：${evidence.assumption}`;
    default:
      return "";
  }
}

/** finding → 报告项。 */
function toWasteItem(finding: Finding): WasteItem {
  const item: WasteItem = {
    id: finding.id,
    callSite: finding.callSite,
    type: finding.type,
    costImpactUsd: roundUsd(finding.costImpactUsd),
    evidence: {
      callSite: finding.callSite,
      byteOffset: finding.byteOffset,
      timestamp: finding.timestamp,
      costImpactUsd: roundUsd(finding.costImpactUsd),
      provider: finding.evidence.provider,
      model: finding.evidence.model,
      confidence: finding.confidence,
      detail: evidenceDetail(finding),
    },
    potential: finding.potential,
    doNotQuote: finding.doNotQuote,
  };
  return item;
}

/** 排序：金额影响降序；同额按时间升序、再按 id 升序（确定性）。 */
function compareItems(a: WasteItem, b: WasteItem): number {
  if (a.costImpactUsd !== b.costImpactUsd) return b.costImpactUsd - a.costImpactUsd;
  if (a.evidence.timestamp !== b.evidence.timestamp) {
    return a.evidence.timestamp < b.evidence.timestamp ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 构建浪费归因报告（纯函数）。
 *
 * - `items` 按金额影响**降序**；
 * - `totalUsd` = 全部 finding 的受影响金额合计；
 * - `confirmedUsd` = 确定类 finding 按「同一 call site 乘性复合」后的确定节省额；
 * - `potentialUsd` = potential 类金额（**不可引用**，do-not-quote）。
 */
export function buildWasteReport(findings: readonly Finding[]): WasteReport {
  const items = findings.map(toWasteItem).sort(compareItems);
  const summary = summarizeFindings(findings);
  const totalUsd = roundUsd(items.reduce((sum, item) => sum + item.costImpactUsd, 0));
  return {
    totalUsd,
    confirmedUsd: summary.confirmedSavingsUsd,
    potentialUsd: summary.potentialSavingsUsd,
    items,
    currency: "USD",
    costBasis: "catalog-estimate",
    hasData: items.length > 0,
  };
}

/**
 * 取 TopN 浪费点（供 widget 用）。
 *
 * 金额影响降序；`n <= 0` 时返回空数组。
 */
export function topWasteItems(report: WasteReport, n: number = 3): WasteItem[] {
  if (!Number.isFinite(n) || n <= 0) return [];
  return [...report.items].sort(compareItems).slice(0, Math.floor(n));
}

/** 字节偏移文案（无偏移的 finding 显式说明「不适用」，避免留白让人误读）。 */
function byteOffsetText(item: WasteItem): string {
  return item.evidence.byteOffset === undefined ? "不适用" : String(item.evidence.byteOffset);
}

/**
 * `/waste` 的输出文案（多行）。
 *
 * 每条 finding **必须含证据**：call site、字节偏移、时间、金额影响；
 * 金额固定两位小数并标注「目录估算」口径。
 */
export function renderWasteReport(report: WasteReport): string {
  const lines: string[] = [`pi-spendscope · 浪费归因（${COST_BASIS_LABEL}）`];

  lines.push(
    `受影响金额合计：${formatUsdAdaptive(report.totalUsd)} · 确定节省额：${formatUsdAdaptive(report.confirmedUsd)} · potential（不可引用）：${formatUsdAdaptive(report.potentialUsd)}`,
  );

  if (!report.hasData || report.items.length === 0) {
    lines.push("还没有可归因的浪费记录：账本里没有足够的请求证据（开启请求捕获后可看到前缀漂移等归因）。");
    return lines.join("\n");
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
  return lines.join("\n");
}

/** widget 标题（验收要求文案含「Top3 浪费点」）。 */
export const WASTE_WIDGET_TITLE = "pi-spendscope · Top3 浪费点（目录估算）";

/**
 * widget 内容（Pi 的 `ctx.ui.setWidget(key, string[])` 需要字符串数组）。
 *
 * 只显示 Top3 浪费点（金额影响降序）；无数据时给出友好空态。
 */
export function renderWasteWidget(report: WasteReport): string[] {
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

/** 定点提醒的目标（只需要 call site；Finding 与 WasteItem 都满足）。 */
export interface NotifyTarget {
  callSite: string;
}

/** 提醒节流状态：记录**已提醒过的 call site**。 */
export interface NotifyState {
  /** 已提醒的 call site 集合（按首次提醒顺序）。 */
  readonly notifiedCallSites: readonly string[];
}

/** 新建提醒状态（空集合）。 */
export function createNotifyState(): NotifyState {
  return { notifiedCallSites: [] };
}

/**
 * 是否应当为这条 finding 提醒：**同一 call site 只提醒一次**。
 *
 * 纯查询（不修改 state）；调用方确认提醒后用 {@link markNotified} 拿到新状态。
 */
export function shouldNotifyWaste(state: NotifyState, finding: NotifyTarget): boolean {
  const notified = state?.notifiedCallSites ?? [];
  return !notified.includes(finding.callSite);
}

/**
 * 记下「这个 call site 已提醒」并返回**新状态**（不修改入参）。
 *
 * 已提醒过则原样返回（幂等）。
 */
export function markNotified(state: NotifyState, finding: NotifyTarget): NotifyState {
  if (!shouldNotifyWaste(state, finding)) return state;
  const notified = state?.notifiedCallSites ?? [];
  return { notifiedCallSites: [...notified, finding.callSite] };
}

/**
 * 定点提醒文案（一行）。
 *
 * potential 类（doNotQuote）**不引用金额**，只给类型与位置。
 */
export function renderWasteAlert(item: WasteItem): string {
  const label = FINDING_TYPE_LABELS[item.type] ?? item.type;
  const offset =
    item.evidence.byteOffset === undefined ? "" : ` · 偏移 ${item.evidence.byteOffset}B`;
  if (item.doNotQuote) {
    return `pi-spendscope: 浪费提醒 · ${label} @ ${item.callSite}${offset}（金额不可引用 · ${COST_BASIS_LABEL}）`;
  }
  return `pi-spendscope: 浪费提醒 · ${label} @ ${item.callSite}${offset} · 金额影响 ${formatUsdAdaptive(item.costImpactUsd)}（${COST_BASIS_LABEL}）`;
}

/**
 * 账本事件 → findings（纯函数，不读文件）。
 *
 * 推导规则（写死在这里，便于复核）：
 *
 * 1. 只用 `kind="usage"` 事件作为「请求」（compaction 不做缓存归因）；
 * 2. 捕获事件（`kind="capture"`）提供归组键与分叉信息：
 *    同会话内按时间 FIFO 配对「先捕获、后 usage」的一对（1:1）；
 * 3. 配对不上的 usage 事件**不产出 finding**（没有 call site 证据就不臆造归因）；
 * 4. 账本只记了分叉偏移，没有请求总长，因此稳定前缀取**下界**
 *    `prefixBytes + 1`（分叉点之前与上一次请求一致 ⇒ 至少覆盖到该偏移 + 1），
 *    这是最小可核对口径，不外推请求总长。
 *
 * TTL 表可注入（缺省用 lib/attribution.ts 的默认表）。
 */
export function findingsFromLedgerEvents(
  events: readonly SpendEvent[],
  options: { ttlTable?: CacheTtlTable } = {},
): Finding[] {
  // 时间线：捕获在前、usage 在后（同一时刻捕获更早发生）。
  const kindRank = (kind: string): number => (kind === "capture" ? 0 : 1);
  const timeline = events
    .filter(
      (event) =>
        event.kind === "usage" ||
        (event.kind === "capture" && typeof event.callSite === "string"),
    )
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      if (a.event.ts !== b.event.ts) return a.event.ts < b.event.ts ? -1 : 1;
      const diff = kindRank(a.event.kind) - kindRank(b.event.kind);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((item) => item.event);

  const pendingBySession = new Map<string, SpendEvent[]>();
  const requests: AttributionRequest[] = [];

  for (const entry of timeline) {
    if (entry.kind === "capture") {
      // 捕获事件入队（按会话 FIFO），等待后续 usage 配对。
      const queue = pendingBySession.get(entry.sessionId) ?? [];
      queue.push(entry);
      pendingBySession.set(entry.sessionId, queue);
      continue;
    }

    const usage = entry;
    const queue = pendingBySession.get(usage.sessionId) ?? [];
    const head = queue[0];
    if (head === undefined) {
      // 没有更早的未配对捕获事件 → 本次请求没有 call site 证据。
      continue;
    }
    queue.shift();

    const capture = head;
    const captureCallSite = capture.callSite;
    if (typeof captureCallSite !== "string" || captureCallSite.length === 0) continue;
    const prefixBytes = capture.prefixBytes;
    const hasDivergence = typeof capture.divergenceReason === "string";
    requests.push({
      callSite: captureCallSite,
      timestamp: usage.ts,
      provider: usage.provider,
      model: usage.model,
      prefixBytes,
      divergenceOffset: capture.divergenceOffset ?? prefixBytes,
      volatile: hasDivergence,
      divergenceReason: capture.divergenceReason,
      stablePrefixBytes:
        hasDivergence && typeof prefixBytes === "number" ? prefixBytes + 1 : undefined,
      cost: {
        input: usage.cost.input,
        output: usage.cost.output,
        cacheRead: usage.cost.cacheRead,
        cacheWrite: usage.cost.cacheWrite,
        total: usage.cost.total,
        totalFromProvider: false,
      },
    });
  }

  return analyzeFindings(
    options.ttlTable === undefined
      ? { requests }
      : { requests, ttlTable: options.ttlTable },
  );
}

/**
 * 账本事件 → 报告（便捷组合：推导 findings → 构建报告）。
 */
export function buildWasteReportFromEvents(
  events: readonly SpendEvent[],
  options: { ttlTable?: CacheTtlTable } = {},
): WasteReport {
  return buildWasteReport(findingsFromLedgerEvents(events, options));
}
