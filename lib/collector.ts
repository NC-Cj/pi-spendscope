/**
 * Pi 事件 → 账本事件的采集映射（无 IO，纯映射）。
 *
 * 约定来源：
 * - 钩子语义：docs/02-Pi-扩展能力与数据落盘.md §3（message_end / session_compact）
 * - Pi 1.8.0 类型：MessageEndEvent.message（AssistantMessage）、
 *   SessionCompactEvent.compactionEntry（CompactionEntry，含 id 与 usage）
 *
 * 这里对 Pi 消息/条目只取本插件需要的字段，用本地宽松类型描述，
 * 避免强依赖宿主包类型（宿主包可能未安装）。
 */
import { createHash } from "node:crypto";

import {
  createSpendEvent,
  type SpendEvent,
} from "./ledger.ts";
import {
  allowsSnippet,
  contentSnippet,
  hashPrefix,
  requestHash,
  type CaptureMode,
  type VolatileReason,
} from "./prefix.ts";

/** Pi 侧 usage 的宽松描述。 */
export interface LooseUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: {
    total?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalFromProvider?: boolean;
  };
}

/** Pi 侧消息的宽松描述（AssistantMessage 及其它角色）。 */
export interface LooseMessage {
  role?: string;
  provider?: string;
  model?: string;
  /** 供应商返回的响应 id，存在时作为 messageId（稳定且唯一）。 */
  responseId?: string;
  /** 请求开始时间（Unix 毫秒）。 */
  timestamp?: number;
  usage?: LooseUsage;
}

/** Pi 侧压缩条目的宽松描述（CompactionEntry）。 */
export interface LooseCompactionEntry {
  /** 会话条目 id（8 位），压缩事件的稳定标识。 */
  id?: string;
  timestamp?: string | number;
  provider?: string;
  model?: string;
  usage?: LooseUsage;
}

/**
 * 同一消息对象多次派发时保持同一 messageId（WeakMap 缓存）。
 * 消息对象不可跨进程复用，故仅用于进程内稳定 id。
 */
const messageIdCache = new WeakMap<object, string>();

let fingerprintSeq = 0;

/**
 * 推导消息 id：
 * 1) 有 responseId → `resp:<responseId>`（供应商响应 id，天然唯一且稳定）
 * 2) 否则 → `fp:<序号>:<指纹>`，指纹由 provider/model/时间戳/usage 推导；
 *    同一消息对象复用时返回同一个 id（见 messageIdCache）。
 */
export function resolveMessageId(message: LooseMessage): string {
  const responseId = message.responseId;
  if (typeof responseId === "string" && responseId.length > 0) {
    return `resp:${responseId}`;
  }
  if (message !== null && typeof message === "object") {
    const cached = messageIdCache.get(message);
    if (cached !== undefined) return cached;
  }
  const usage = message.usage ?? {};
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        message.provider ?? "",
        message.model ?? "",
        message.timestamp ?? 0,
        usage.input ?? 0,
        usage.output ?? 0,
        usage.cacheRead ?? 0,
        usage.cacheWrite ?? 0,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  const id = `fp:${fingerprintSeq++}:${fingerprint}`;
  if (message !== null && typeof message === "object") {
    messageIdCache.set(message, id);
  }
  return id;
}

/**
 * 由 message_end 的消息构造 usage 事件；无 usage 的消息（如用户输入）返回 null。
 */
export function buildUsageEvent(message: LooseMessage, sessionId: string): SpendEvent | null {
  const usage = message?.usage;
  if (!usage) return null;
  const cost = usage.cost ?? {};
  return createSpendEvent({
    kind: "usage",
    sessionId,
    messageId: resolveMessageId(message),
    ts: message.timestamp,
    provider: message.provider,
    model: message.model,
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
    },
    cost: {
      total: cost.total,
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      totalFromProvider: cost.totalFromProvider,
    },
  });
}

/**
 * 压缩事件的模型来源（由调用方从 Pi 上下文补齐）。
 *
 * 【为什么需要】Pi 的 `CompactionEntry` 本身**没有** provider/model 字段
 * （只有 type / summary / usage / …），压缩事件若直接取条目上的字段，
 * 永远只会得到占位符 "unknown"，压缩金额就无法归因到具体模型。
 * 因此调用方（如 index.ts 的 `session_compact` 钩子）用 `ctx.model` 补齐。
 */
export interface CompactionModelSource {
  /** provider id（如 "anthropic"）。 */
  provider?: string;
  /** 模型 id（如 "claude-opus-5"；与 `AssistantMessage.model` 同一口径）。 */
  model?: string;
}

/** 取第一个非空字符串（provider / model 的取值优先级用）。 */
function firstNonEmptyString(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/**
 * 由 session_compact 的压缩条目构造 compaction 事件；无 usage 时返回 null。
 * messageId 用 `compact:<条目 id>`，保证同一压缩不会重复记账。
 *
 * provider / model 取值优先级：**opts > entry > 缺失**；
 * 两者都取不到时按现状记为占位符 "unknown"，并置 `modelUnknown: true`
 * （供报告层显示「模型未知」，金额口径不受影响）。
 */
export function buildCompactionEvent(
  entry: LooseCompactionEntry,
  sessionId: string,
  opts?: CompactionModelSource,
): SpendEvent | null {
  const usage = entry?.usage;
  if (!usage) return null;
  const cost = usage.cost ?? {};
  const provider = firstNonEmptyString(opts?.provider, entry?.provider);
  const model = firstNonEmptyString(opts?.model, entry?.model);
  return createSpendEvent({
    kind: "compaction",
    sessionId,
    messageId: typeof entry.id === "string" && entry.id.length > 0 ? `compact:${entry.id}` : undefined,
    ts: entry.timestamp,
    provider,
    model,
    modelUnknown: model === undefined,
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
    },
    cost: {
      total: cost.total,
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      totalFromProvider: cost.totalFromProvider,
    },
  });
}

/** 构造捕获事件的输入。 */
export interface CaptureEventInput {
  /** Pi 发出的 provider 请求 payload（结构未固定，宽松处理）。 */
  payload: unknown;
  /** 捕获模式：off 不捕获；hash（默认）只留指纹 + 骨架片段；full 允许留内容片段。 */
  mode: CaptureMode;
  sessionId: string;
  /** 本次请求的唯一 id（调用方提供，保证每次 provider 请求都单独记账）。 */
  messageId: string;
  ts?: string | number;
  provider?: string;
  model?: string;
  /** 归组键（call site）；归组与分叉推断见 lib/callsite.ts。 */
  callSite?: string;
  /** 与同 call site 上一请求的公共前缀字节数。 */
  prefixBytes?: number;
  /** 分叉字节偏移（= prefixBytes）。 */
  divergenceOffset?: number;
  /** 分叉点附近的易变内容类型。 */
  divergenceReason?: VolatileReason;
}

/** 从 payload 里取字符串字段（provider / model），取不到返回 undefined。 */
function payloadString(payload: unknown, key: string): string | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 由 before_provider_request 的请求 payload 构造捕获事件（kind="capture"）。
 *
 * 模式语义（docs/04 §7）：
 * - `off` → 不捕获，返回 null；
 * - `hash`（默认）→ 只写 `requestHash` + **归一化骨架**的短片段（≤200 字节），
 *   骨架不含任何内容 → 账本里不可能出现 prompt 明文，`containsPlaintext` 为 false；
 * - `full` → 允许写归一化后的内容片段，并标记 `containsPlaintext: true`
 *   （供后续 UI 明示「将保留请求体片段」）。
 *
 * 片段权限由 `allowsSnippet(mode)` 判定：**只有 full 模式允许存内容片段**。
 * hash 模式下即使为了算分叉需要原文上下文，也只把**偏移量与易变分类结果**写进账本。
 */
export function buildCaptureEvent(input: CaptureEventInput): SpendEvent | null {
  const mode = input.mode;
  if (mode === "off") return null;

  let snippet = "";
  let containsPlaintext = false;
  if (allowsSnippet(mode)) {
    const content = contentSnippet(input.payload);
    snippet = content.snippet;
    containsPlaintext = true;
  } else {
    snippet = hashPrefix(input.payload).snippet;
  }

  return createSpendEvent({
    kind: "capture",
    sessionId: input.sessionId,
    messageId: input.messageId,
    ts: input.ts,
    provider: input.provider ?? payloadString(input.payload, "provider"),
    model: input.model ?? payloadString(input.payload, "model"),
    requestHash: requestHash(input.payload),
    captureMode: mode,
    prefixSnippet: snippet,
    containsPlaintext,
    callSite: input.callSite,
    prefixBytes: input.prefixBytes,
    divergenceOffset: input.divergenceOffset,
    divergenceReason: input.divergenceReason,
  });
}
