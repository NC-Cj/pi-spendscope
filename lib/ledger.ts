/**
 * 账本核心 —— 纯函数（事件规范化 / 去重 / 聚合口径）。
 *
 * 约定来源：
 * - 事件字段语义：docs/04-设计方案.md §5（SpendEvent）
 * - 去重键 (sessionId, messageId)：docs/02-Pi-扩展能力与数据落盘.md §5「重复计数风险」
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6
 *
 * 本文件不依赖 Pi 运行时，也不做任何 IO：可在无 Pi 环境下单测。
 * 落盘层见 lib/ledger-store.ts；Pi 事件采集见 lib/collector.ts。
 */
import type { CaptureMode, VolatileReason } from "./prefix.ts";

/** 事件类别：普通模型调用 / 上下文压缩 / 请求捕获（指纹）。 */
export type SpendEventKind = "usage" | "compaction" | "capture";

/**
 * 捕获模式：off = 不捕获；hash = 只留指纹 + 骨架片段（默认）；full = 允许留内容片段。
 * 定义在 lib/prefix.ts（此处仅类型引用，避免运行时耦合）。
 */
export type { CaptureMode };

/** token 用量（只保留账本关心的四类）。 */
export interface SpendUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 金额明细，单位 USD。 */
export interface SpendCost {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** false = 目录估算（Pi 内置定价目录）；true = 供应商真实账单。本插件只按 false 口径记账。 */
  totalFromProvider?: boolean;
}

/** 一条账本事件。 */
export interface SpendEvent {
  kind: SpendEventKind;
  sessionId: string;
  messageId: string;
  /** ISO 时间戳（字符串）。 */
  ts: string;
  provider: string;
  model: string;
  /**
   * 模型未知标记：true = 模型取不到（model 归一化为占位符 "unknown"）。
   *
   * 报告层据此显示「模型未知」，避免把占位符当成真实模型名展示。
   * 模型已知时该字段缺省（不写 false）。
   */
  modelUnknown?: boolean;
  usage: SpendUsage;
  cost: SpendCost;
  currency: "USD";
  /** 捕获事件（kind="capture"）的请求体指纹；其余事件为 undefined。 */
  requestHash?: string;
  /** 捕获事件使用的捕获模式。 */
  captureMode?: CaptureMode;
  /** 捕获事件保存的片段（≤200 字节）；hash 模式下来自骨架（无内容明文）。 */
  prefixSnippet?: string;
  /** 片段是否含明文（仅 full 模式为 true）。 */
  containsPlaintext?: boolean;
  /** 捕获事件的归组键（call site）。 */
  callSite?: string;
  /** 与同 call site 上一请求的公共前缀字节数。 */
  prefixBytes?: number;
  /** 分叉字节偏移（= prefixBytes）。 */
  divergenceOffset?: number;
  /** 分叉点附近的易变内容类型（timestamp / uuid / absolute-path / autoincrement / unknown）。 */
  divergenceReason?: VolatileReason;
}

/** 写入事件时的输入（字段可缺省，缺省值由 normalize* 补齐）。 */
export interface SpendEventInput {
  kind: SpendEventKind;
  sessionId: string;
  messageId?: string;
  ts?: string | number;
  provider?: string;
  model?: string;
  /** 模型未知标记（显式声明 true 时保留；缺省则按 model 是否取到推导）。 */
  modelUnknown?: boolean;
  usage?: Partial<SpendUsage>;
  cost?: Partial<SpendCost>;
  currency?: "USD";
  requestHash?: string;
  captureMode?: CaptureMode;
  prefixSnippet?: string;
  containsPlaintext?: boolean;
  callSite?: string;
  prefixBytes?: number;
  divergenceOffset?: number;
  divergenceReason?: VolatileReason;
}

/** 单个口径桶的合计。 */
export interface LedgerTotals {
  /** 事件数（同一去重键只计一次）。 */
  count: number;
  /** 金额合计（USD，目录估算口径）。 */
  totalCost: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * 聚合结果。
 *
 * 口径约定：usage 桶 = 普通模型调用总额；compaction 桶 = 压缩成本单列统计，
 * 两者的金额互不混入（compaction 不计入 usage.totalCost）。
 */
export interface LedgerSummary {
  usage: LedgerTotals;
  compaction: LedgerTotals;
  /** 捕获事件桶：只有次数，无金额（捕获事件不产生费用）。 */
  capture: LedgerTotals;
  currency: "USD";
  /** 金额口径标记：始终为「目录估算」。 */
  costBasis: "catalog-estimate";
  /** 去重后的事件总数。 */
  totalEvents: number;
}

/** 写入结果状态：added = 新增；duplicate = 已存在（未累加、未报错）。 */
export type WriteStatus = "added" | "duplicate";

/** 写入结果。 */
export interface WriteResult {
  status: WriteStatus;
  /** 去重键。 */
  key: string;
  /** 写入后的事件列表（纯函数，不修改入参）。 */
  events: SpendEvent[];
  /** 传入的事件（规范化后）。 */
  event: SpendEvent;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 规范化 token 用量：缺省/非法值按 0 处理。 */
export function normalizeUsage(raw: Partial<SpendUsage> | undefined | null): SpendUsage {
  return {
    input: num(raw?.input),
    output: num(raw?.output),
    cacheRead: num(raw?.cacheRead),
    cacheWrite: num(raw?.cacheWrite),
  };
}

/** 规范化金额：total 缺省时由四项之和推导。 */
export function normalizeCost(raw: Partial<SpendCost> | undefined | null): SpendCost {
  const input = num(raw?.input);
  const output = num(raw?.output);
  const cacheRead = num(raw?.cacheRead);
  const cacheWrite = num(raw?.cacheWrite);
  const total =
    typeof raw?.total === "number" && Number.isFinite(raw.total)
      ? raw.total
      : input + output + cacheRead + cacheWrite;
  const cost: SpendCost = { total, input, output, cacheRead, cacheWrite };
  if (raw?.totalFromProvider !== undefined) {
    cost.totalFromProvider = raw.totalFromProvider === true;
  }
  return cost;
}

/** 时间戳规范化：毫秒数字 → ISO 字符串；字符串原样保留；缺省取当前时间。 */
export function normalizeTs(raw: string | number | undefined | null): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return new Date(raw).toISOString();
  if (typeof raw === "string" && raw.length > 0) return raw;
  return new Date().toISOString();
}

/**
 * 构造一条规范化的账本事件。
 *
 * messageId 缺省时按 kind 生成占位 id：
 * - usage → `msg:<ts>`
 * - compaction → `compact:<ts>`
 * - capture → `cap:<ts>`
 * 该占位只在同一毫秒内重复出现时才会撞键；采集层（lib/collector.ts）会给出更稳的 id。
 */
export function createSpendEvent(input: SpendEventInput): SpendEvent {
  const kind: SpendEventKind =
    input.kind === "compaction" ? "compaction" : input.kind === "capture" ? "capture" : "usage";
  const ts = normalizeTs(input.ts);
  const messageId =
    typeof input.messageId === "string" && input.messageId.length > 0
      ? input.messageId
      : `${kind === "compaction" ? "compact" : kind === "capture" ? "cap" : "msg"}:${ts}`;
  const provider =
    typeof input.provider === "string" && input.provider.length > 0 ? input.provider : "unknown";
  const model =
    typeof input.model === "string" && input.model.length > 0 ? input.model : "unknown";
  const event: SpendEvent = {
    kind,
    sessionId: typeof input.sessionId === "string" ? input.sessionId : "",
    messageId,
    ts,
    provider,
    model,
    usage: normalizeUsage(input.usage),
    cost: normalizeCost(input.cost),
    currency: input.currency ?? "USD",
  };
  // 模型未知标记：显式声明为 true 时保留；模型归一化为占位符 "unknown" 时一律标为未知
  // （显式 false 不能把占位符伪装成已知模型）。模型已知时该字段缺省（不写 false）。
  const modelUnknown = input.modelUnknown === true || model === "unknown";
  if (modelUnknown) event.modelUnknown = true;
  // 捕获字段只在 capture 事件上保留；读回账本时同样要保住它们。
  if (kind === "capture") {
    if (typeof input.requestHash === "string") event.requestHash = input.requestHash;
    if (input.captureMode !== undefined) event.captureMode = input.captureMode;
    if (typeof input.prefixSnippet === "string") event.prefixSnippet = input.prefixSnippet;
    if (input.containsPlaintext !== undefined) event.containsPlaintext = input.containsPlaintext;
    if (typeof input.callSite === "string" && input.callSite.length > 0) {
      event.callSite = input.callSite;
    }
    if (typeof input.prefixBytes === "number" && Number.isFinite(input.prefixBytes)) {
      event.prefixBytes = input.prefixBytes;
    }
    if (typeof input.divergenceOffset === "number" && Number.isFinite(input.divergenceOffset)) {
      event.divergenceOffset = input.divergenceOffset;
    }
    if (input.divergenceReason !== undefined) event.divergenceReason = input.divergenceReason;
  }
  return event;
}

/** 去重键：(sessionId, messageId)。 */
export function dedupKey(event: Pick<SpendEvent, "sessionId" | "messageId">): string {
  return `${event.sessionId}|${event.messageId}`;
}

/**
 * 写入事件（纯函数）：同一去重键重复写入不累加、不报错，返回 duplicate。
 */
export function writeEvent(events: readonly SpendEvent[], event: SpendEvent): WriteResult {
  const key = dedupKey(event);
  const exists = events.some((existing) => dedupKey(existing) === key);
  if (exists) {
    return { status: "duplicate", key, events: [...events], event };
  }
  return { status: "added", key, events: [...events, event], event };
}

function emptyTotals(): LedgerTotals {
  return {
    count: 0,
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/**
 * 聚合口径：
 * - usage 桶 = 普通模型调用总额（cost.total 之和）
 * - compaction 桶 = 压缩成本单列（不混入 usage 总额）
 * - 聚合阶段同样按去重键去重，即使上游写入重复也不会双算。
 */
export function aggregate(events: readonly SpendEvent[]): LedgerSummary {
  const seen = new Set<string>();
  const usage = emptyTotals();
  const compaction = emptyTotals();
  const capture = emptyTotals();
  let totalEvents = 0;

  for (const event of events) {
    const key = dedupKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    totalEvents += 1;

    // 捕获事件只计数，不进金额桶（避免污染「今日花费 / 调用次数」）。
    if (event.kind === "capture") {
      capture.count += 1;
      continue;
    }
    const bucket = event.kind === "compaction" ? compaction : usage;
    bucket.count += 1;
    bucket.totalCost += event.cost.total;
    bucket.inputCost += event.cost.input;
    bucket.outputCost += event.cost.output;
    bucket.cacheReadCost += event.cost.cacheRead;
    bucket.cacheWriteCost += event.cost.cacheWrite;
    bucket.inputTokens += event.usage.input;
    bucket.outputTokens += event.usage.output;
    bucket.cacheReadTokens += event.usage.cacheRead;
    bucket.cacheWriteTokens += event.usage.cacheWrite;
  }

  return {
    usage,
    compaction,
    capture,
    currency: "USD",
    costBasis: "catalog-estimate",
    totalEvents,
  };
}
