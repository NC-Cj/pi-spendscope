/**
 * call site 归组 v2 —— 修掉真机实测到的 P1 缺陷：归组键塌缩。
 *
 * 【为什么有这个模块（T-027）】
 * 真机 Pi 的 provider 请求每轮都携带**全套工具定义**（实测 21 个工具），
 * 而旧实现 `lib/callsite.ts` 的 `deriveCallSiteFromToolCall` 把本次请求里的
 * **全部工具名**排序后用 `+` 拼成归组键（形如
 * `tool:acp_cache+acp_read_original_image+…+write`）。结果：
 * 16 次真实请求全部塌缩成同一个 call site，`/waste` 里每条 finding 的
 * call site 都是这串巨型字符串 → 归因无法定位到真实任务。
 *
 * 【v2 的做法】
 * - 主干 = **请求体骨架 hash**（`skel:<12 位 hex>`）：骨架只取「身份字段」
 *   （模型名 / system 头部摘要 / **首个 user 消息**（任务锚点）/ 工具名摘要），
 *   **不含 messages 历史**——因为真实请求体是累积式的（后一次 = 前一次 + 新增），
 *   对整个 payload 前 N 字节直接 hash 会随会话增长而漂移（见下方「稳定性取舍」）。
 * - 工具名**只取摘要**（排序后取 sha256 前 4 位，`~t3f9a`），**绝不拼接全清单**。
 * - 键总长 **≤ 40 字符**（`MAX_CALLSITE_V2_LENGTH`），人眼可读。
 *
 * 【稳定性取舍（重要）】
 * 真实请求体是累积式的：第 N 次请求 = 第 N-1 次请求 + 新增内容。
 * 若按「整个 payload 前 N 字节」做 hash，会话一长键就变 → 同一任务被拆成多个组。
 * 因此 v2 的骨架**显式排除 messages 历史**，只用：
 * ① 模型名；② system 提示词头部（默认前 256 字节，易变串已抹平）；
 * ③ **首个 user 消息**（默认前 512 字节）——它是「任务锚点」：
 *    同一任务的多轮请求里它不变，不同任务它必变；
 * ④ 工具名摘要 + 工具数量（同一会话内工具集恒定）。
 * 取舍代价：**上下文压缩**（compaction）把首个 user 消息挤掉后，键会变化 →
 * 压缩前后会被视为两个归组；这是可接受的（压缩本身就是缓存前缀的大幅变化）。
 *
 * 【降级策略】
 * 纯函数层面无法保证稳定时（例如 payload 里既没有 model / system / tools，
 * 也没有 user 消息）：退化到「工具摘要」→ 再退化到「时间桶」
 * （`time:<桶号>`，默认窗口 2s，同窗内沿用上一归组键）。降级路径都在注释里标明。
 *
 * 本模块**不做任何 IO**；只 import `node:crypto` 与只读的既有 lib 模块
 * （`lib/prefix.ts`、`lib/callsite.ts`）。
 */
import { createHash } from "node:crypto";

import { extractToolCallInfo } from "./callsite.ts";
import type { ToolCallInfo } from "./callsite.ts";
import {
  analyzePrefix,
  canonicalizePayload,
  serializePayloadBytes,
  stableStringify,
} from "./prefix.ts";
import type { VolatileReason } from "./prefix.ts";

/** 归组键最大长度（字符）：验收要求 ≤ 40。 */
export const MAX_CALLSITE_V2_LENGTH = 40;

/** 骨架 hash 输出长度（十六进制字符数）。 */
export const CALLSITE_V2_SKELETON_HASH_LENGTH = 12;

/** 工具名摘要长度（十六进制字符数）。 */
export const CALLSITE_V2_TOOL_DIGEST_LENGTH = 4;

/** 任务锚点（首个 user 消息）取前多少字节参与骨架 hash。 */
export const DEFAULT_TASK_ANCHOR_BYTES = 512;

/** system 提示词取前多少字节参与骨架 hash。 */
export const DEFAULT_SYSTEM_HEAD_BYTES = 256;

/** 时间桶降级的默认窗口（毫秒）。 */
export const DEFAULT_TIME_WINDOW_MS_V2 = 2000;

/** 归组键的推断来源（便于排查「为什么这两条请求归到一组」）。 */
export type CallSiteV2Source = "explicit" | "skeleton" | "tool" | "time";

/** 归组键推断结果（带来源，便于展示与排查）。 */
export interface CallSiteV2Derivation {
  /** 归组键（长度 ≤ {@link MAX_CALLSITE_V2_LENGTH}）。 */
  callSite: string;
  /** 推断来源。 */
  source: CallSiteV2Source;
}

/** sha256 十六进制摘要。 */
function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

/** 按字节截断（不切断多字节字符）。 */
function headBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(text, "utf-8");
  if (buffer.length <= maxBytes) return text;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const decoded = decoder.decode(buffer.subarray(0, maxBytes));
  return decoded.endsWith("�") ? decoded.slice(0, -1) : decoded;
}

/**
 * 抹平「嵌在文本里的易变内容」（时间戳 / UUID）。
 *
 * `lib/prefix.ts` 的 `canonicalizePayload` 只归一化**整个字符串**就是时间戳的情形；
 * 而 system 提示词里常见的是「run_at: 2026-12-11T10:00:00Z」这种内嵌形态，
 * 会让骨架 hash 每轮都变 → 归组键漂移。这里做一次就地替换。
 */
const VOLATILE_SUBSTRING =
  /(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function stripVolatile(text: string): string {
  return text.replace(VOLATILE_SUBSTRING, "<volatile>");
}

/** 键长度保护（硬上限 40 字符）。 */
function fitKey(key: string): string {
  return key.length <= MAX_CALLSITE_V2_LENGTH ? key : key.slice(0, MAX_CALLSITE_V2_LENGTH);
}

/** 从 payload 顶层取字符串字段。 */
function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 宽松取 payload 的顶层字段（payload 可能不是对象）。 */
function topLevel(payload: unknown): Record<string, unknown> {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
}

/** 从 content 字段抽取纯文本（字符串 / 文本块数组都支持）。 */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (part !== null && typeof part === "object") {
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string") parts.push(record.text);
    }
  }
  return parts.join("\n");
}

/**
 * 抽取 payload 里的**工具定义名**（`tools[].function.name` 或 `tools[].name`）。
 *
 * 只取「本次请求可用的工具集」，**不含** messages 里历史的 tool_calls
 * （历史会随任务推进变化，会污染骨架 hash）。
 */
export function extractToolDefinitionNames(payload: unknown): string[] {
  const source = topLevel(payload);
  if (!Array.isArray(source.tools)) return [];
  const names: string[] = [];
  for (const entry of source.tools) {
    if (entry === null || typeof entry !== "object") continue;
    const tool = entry as Record<string, unknown>;
    const fn = tool.function;
    if (fn !== null && typeof fn === "object") {
      const name = (fn as Record<string, unknown>).name;
      if (typeof name === "string" && name.length > 0) names.push(name);
      continue;
    }
    const name = tool.name;
    if (typeof name === "string" && name.length > 0) names.push(name);
  }
  return names;
}

/**
 * 工具名摘要（排序后 sha256 前 4 位）。
 *
 * **只取摘要**：工具名清单不落进归组键，避免旧实现那种
 * 「21 个工具名拼成长串 → 所有请求塌缩成同一 call site」的问题。
 */
export function toolNamesDigest(names: readonly string[]): string {
  const cleaned = [...new Set(names.filter((name) => name.trim().length > 0))].sort();
  if (cleaned.length === 0) return "";
  return sha256Hex(cleaned.join("\n")).slice(0, CALLSITE_V2_TOOL_DIGEST_LENGTH);
}

/** 抽取 system 提示词文本（顶层 `system`，或 messages 里的 system 角色）。 */
function extractSystemText(payload: unknown): string {
  const source = topLevel(payload);
  const system = source.system;
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return extractText(system);
  const messages = source.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (message === null || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.role === "system") return extractText(record.content);
    }
  }
  return "";
}

/**
 * 抽取**首个 user 消息**的文本（任务锚点）。
 *
 * 同一任务的多轮请求里它不变（累积式请求保留历史），不同任务它必变。
 */
function extractFirstUserText(payload: unknown): string {
  const source = topLevel(payload);
  const messages = source.messages;
  if (!Array.isArray(messages)) return "";
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const record = message as Record<string, unknown>;
    if (record.role !== "user") continue;
    return extractText(record.content);
  }
  return "";
}

/** 请求体的「身份骨架」（只含身份字段，不含 messages 历史）。 */
export interface CallSiteV2Skeleton {
  /** 模型名。 */
  model?: string;
  /** system 提示词头部摘要（易变串已抹平）。 */
  systemDigest?: string;
  /** 首个 user 消息摘要（任务锚点）。 */
  taskDigest?: string;
  /** 工具名摘要（不落全清单）。 */
  toolDigest?: string;
  /** 工具数量。 */
  toolCount: number;
}

/** 骨架 hash 的输入选项。 */
export interface CallSiteV2SkeletonOptions {
  /** 任务锚点取前多少字节。 */
  taskAnchorBytes?: number;
  /** system 头部取前多少字节。 */
  systemHeadBytes?: number;
}

/**
 * 从 payload 推导身份骨架。
 *
 * 只取身份字段（模型 / system 头部 / 首个 user 消息 / 工具摘要），
 * **排除 messages 历史**——累积式请求体随会话增长，直接 hash 前 N 字节会漂移。
 */
export function deriveCallSiteV2Skeleton(
  payload: unknown,
  options: CallSiteV2SkeletonOptions = {},
): CallSiteV2Skeleton {
  const taskAnchorBytes = options.taskAnchorBytes ?? DEFAULT_TASK_ANCHOR_BYTES;
  const systemHeadBytes = options.systemHeadBytes ?? DEFAULT_SYSTEM_HEAD_BYTES;
  const canonical = topLevel(canonicalizePayload(payload));

  const skeleton: CallSiteV2Skeleton = { toolCount: 0 };
  const model = readString(canonical, "model");
  if (model !== undefined) skeleton.model = model;

  const systemText = extractSystemText(payload);
  if (systemText.length > 0) {
    skeleton.systemDigest = sha256Hex(stripVolatile(headBytes(systemText, systemHeadBytes)));
  }

  const taskText = extractFirstUserText(payload);
  if (taskText.length > 0) {
    skeleton.taskDigest = sha256Hex(stripVolatile(headBytes(taskText, taskAnchorBytes)));
  }

  const toolNames = extractToolDefinitionNames(payload);
  skeleton.toolCount = toolNames.length;
  if (toolNames.length > 0) skeleton.toolDigest = toolNamesDigest(toolNames);

  return skeleton;
}

/** 骨架 → 骨架 hash（12 位 hex）。 */
export function callSiteV2SkeletonHash(skeleton: CallSiteV2Skeleton): string {
  const canonical = stableStringify({
    model: skeleton.model ?? "",
    system: skeleton.systemDigest ?? "",
    task: skeleton.taskDigest ?? "",
    tools: skeleton.toolDigest ?? "",
    toolCount: skeleton.toolCount,
  });
  return sha256Hex(canonical).slice(0, CALLSITE_V2_SKELETON_HASH_LENGTH);
}

/** 归组键推断的输入。 */
export interface CallSiteV2Input {
  /** provider 请求 payload（骨架 hash 的来源）。 */
  payload?: unknown;
  /** 显式指定的归组键（最高优先级；超长会被截到 40 字符）。 */
  callSite?: string;
  /** 工具调用信息（不给则从 payload 里抽）。 */
  toolCall?: ToolCallInfo | ToolCallInfo[];
  /** 当前请求时间（毫秒）。 */
  now?: number;
  /** 上一次请求的时间（毫秒）；时间桶降级时用来判断是否同窗。 */
  previousTs?: number;
  /** 上一次请求的归组键（时间桶降级时沿用，保证同组键稳定）。 */
  previousCallSite?: string;
  /** 时间桶窗口（毫秒）。 */
  timeWindowMs?: number;
  /** 任务锚点字节数。 */
  taskAnchorBytes?: number;
  /** system 头部字节数。 */
  systemHeadBytes?: number;
}

/** 工具调用信息归一化（数组 / 单个 / 从 payload 抽）。 */
function resolveToolCalls(input: CallSiteV2Input): ToolCallInfo[] {
  const provided =
    input.toolCall === undefined
      ? []
      : Array.isArray(input.toolCall)
        ? input.toolCall
        : [input.toolCall];
  if (provided.length > 0) return provided;
  return extractToolCallInfo(input.payload);
}

/**
 * 推导 call site 归组键（v2）。
 *
 * 优先级：显式传入 > 请求体骨架 hash > 工具摘要 > 时间桶（降级）。
 *
 * 键形如：
 * - `skel:3f9a1c7d2b04~t7ac1`（骨架 hash + 工具摘要）
 * - `tool:read_file:call_abc`（单工具 + 调用 id）
 * - `time:57812345`（降级：时间桶）
 *
 * 长度恒 ≤ {@link MAX_CALLSITE_V2_LENGTH}。
 */
export function deriveCallSiteV2(input: CallSiteV2Input): CallSiteV2Derivation {
  const explicit = typeof input.callSite === "string" ? input.callSite.trim() : "";
  if (explicit.length > 0) return { callSite: fitKey(explicit), source: "explicit" };

  const payload = input.payload;
  if (payload !== undefined && payload !== null) {
    const skeleton = deriveCallSiteV2Skeleton(payload, {
      taskAnchorBytes: input.taskAnchorBytes,
      systemHeadBytes: input.systemHeadBytes,
    });
    const hasIdentity =
      skeleton.model !== undefined ||
      skeleton.systemDigest !== undefined ||
      skeleton.taskDigest !== undefined ||
      skeleton.toolDigest !== undefined;
    if (hasIdentity) {
      const hash = callSiteV2SkeletonHash(skeleton);
      const suffix = skeleton.toolDigest === undefined ? "" : `~t${skeleton.toolDigest}`;
      return { callSite: fitKey(`skel:${hash}${suffix}`), source: "skeleton" };
    }
  }

  const tools = resolveToolCalls(input);
  const names = tools
    .map((tool) => (typeof tool.name === "string" ? tool.name.trim() : ""))
    .filter((name) => name.length > 0);
  if (names.length > 0) {
    const sorted = [...names].sort();
    const primary = sorted[0];
    const id = tools.find((tool) => typeof tool.id === "string" && tool.id.length > 0)?.id;
    const idPart = typeof id === "string" && id.length > 0 ? `:${id.slice(0, 8)}` : "";
    // 多个工具时只带摘要，绝不拼全清单（旧实现的塌缩根因）。
    const digestPart = sorted.length > 1 ? `~${toolNamesDigest(names)}` : "";
    return { callSite: fitKey(`tool:${primary}${idPart}${digestPart}`), source: "tool" };
  }

  // 降级：时间桶（同窗沿用上一归组键 → 同键稳定）。
  const now = typeof input.now === "number" ? input.now : Date.now();
  const windowMs =
    typeof input.timeWindowMs === "number" && input.timeWindowMs > 0
      ? input.timeWindowMs
      : DEFAULT_TIME_WINDOW_MS_V2;
  const previousTs = input.previousTs;
  if (
    typeof previousTs === "number" &&
    now - previousTs <= windowMs &&
    typeof input.previousCallSite === "string" &&
    input.previousCallSite.length > 0
  ) {
    return { callSite: fitKey(input.previousCallSite), source: "time" };
  }
  return { callSite: `time:${Math.floor(now / windowMs)}`, source: "time" };
}

/** 只要归组键（不要来源）。 */
export function deriveCallSiteV2Key(input: CallSiteV2Input): string {
  return deriveCallSiteV2(input).callSite;
}

/* ------------------------------------------------------------------ *
 * 请求体形状（判断「累积式追加」用）
 * ------------------------------------------------------------------ */

/**
 * 请求体的结构摘要。
 *
 * - `headDigest`：除 `messages` 以外的全部顶层字段（模型 / system / tools …）的摘要；
 * - `messageDigests`：每条消息各自的摘要（按顺序）。
 *
 * 只存摘要，不存明文 → 内存占用与旧 tracker 存整份字节串同量级但更省。
 */
export interface PayloadShape {
  /** 非 messages 部分的摘要。 */
  headDigest: string;
  /** 每条消息的摘要（按顺序）。 */
  messageDigests: string[];
}

/** 推导请求体的结构摘要。 */
export function derivePayloadShape(payload: unknown): PayloadShape {
  const canonical = topLevel(canonicalizePayload(payload));
  const head: Record<string, unknown> = {};
  for (const key of Object.keys(canonical).sort()) {
    if (key === "messages") continue;
    head[key] = canonical[key];
  }
  const messages = Array.isArray(canonical.messages) ? canonical.messages : [];
  return {
    headDigest: sha256Hex(stableStringify(head)),
    messageDigests: messages.map((message) => sha256Hex(stableStringify(message))),
  };
}

/**
 * 当前请求是否是上一请求的**累积式追加**（后一次 = 前一次 + 新增内容）。
 *
 * 判定：头部摘要一致，且上一请求的消息序列是当前请求消息序列的**前缀**。
 * 真机 P1 的核心：真实 Pi 请求体就是这样，所以这种情形**不是**前缀漂移。
 */
export function isAppendExtension(prev: PayloadShape, curr: PayloadShape): boolean {
  if (prev.headDigest !== curr.headDigest) return false;
  if (prev.messageDigests.length > curr.messageDigests.length) return false;
  for (let index = 0; index < prev.messageDigests.length; index += 1) {
    if (prev.messageDigests[index] !== curr.messageDigests[index]) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * 追踪器（v2）：归组键 + 「追加 vs 改写」判定
 * ------------------------------------------------------------------ */

/** 追踪器配置。 */
export interface CallSiteTrackerV2Options {
  /** 最多保留多少个 call site 的最近请求（超出后淘汰最旧的）。 */
  maxSites?: number;
  /** 最多保留多少个会话的追踪状态（超出后淘汰最旧的）。 */
  maxSessions?: number;
  /** 时间桶窗口（毫秒）。 */
  timeWindowMs?: number;
  /** 任务锚点字节数。 */
  taskAnchorBytes?: number;
  /** system 头部字节数。 */
  systemHeadBytes?: number;
}

/** 一次请求的追踪结果。 */
export interface TrackedRequestV2 {
  /** 归组键（≤ 40 字符）。 */
  callSite: string;
  /** 与上一请求（同 call site）的公共前缀字节数；该 call site 首次出现时为 undefined。 */
  prefixBytes?: number;
  /** 分叉字节偏移（= prefixBytes）。 */
  divergenceOffset?: number;
  /**
   * 分叉点附近的易变内容类型。
   *
   * **v2 语义**：只有「结构性改写」才给值；累积式追加（append）一律为 undefined
   * ——旧实现把追加也判成易变分叉，导致真机每次请求都报前缀漂移（只差 1 字节的噪声）。
   */
  divergenceReason?: VolatileReason;
  /** 本次请求是否为「上一请求 + 追加内容」（累积式）。 */
  appendOnly?: boolean;
}

/** 一个会话内的追踪状态（按会话隔离，避免跨会话比前缀）。 */
interface SessionStateV2 {
  /** 每个 call site 最近一次请求的字节串 + 结构摘要（内存态，含明文，禁止落盘）。 */
  readonly lastByCallSite: Map<string, { bytes: Buffer; shape: PayloadShape; ts: number }>;
  /** 上一次请求的时间（毫秒）。 */
  lastTs: number | undefined;
  /** 上一次请求的归组键。 */
  lastCallSite: string | undefined;
}

/**
 * 内存态的 call site 追踪器（v2）。
 *
 * 与 `lib/callsite.ts` 的 `CallSiteTracker` 的差别：
 * 1. 归组键用 v2 骨架 hash（不再塌缩）；
 * 2. **区分「累积式追加」与「结构性改写」**：追加时 `divergenceReason` 为 undefined
 *    （不产生漂移信号），改写时才给漂移信号（真机 P1 降噪的关键）。
 *
 * 只在内存里保留最近一次请求的字节串与结构摘要（含明文，仅用于内存比较，禁止落盘）。
 */
export class CallSiteTrackerV2 {
  private readonly sessions = new Map<string, SessionStateV2>();
  private readonly maxSites: number;
  private readonly maxSessions: number;
  private readonly timeWindowMs: number;
  private readonly taskAnchorBytes: number | undefined;
  private readonly systemHeadBytes: number | undefined;

  constructor(options: CallSiteTrackerV2Options = {}) {
    this.maxSites = options.maxSites ?? 64;
    this.maxSessions = options.maxSessions ?? 8;
    this.timeWindowMs = options.timeWindowMs ?? DEFAULT_TIME_WINDOW_MS_V2;
    this.taskAnchorBytes = options.taskAnchorBytes;
    this.systemHeadBytes = options.systemHeadBytes;
  }

  /** 处理一次请求：算归组键，并判定「追加 vs 改写」。 */
  observe(input: {
    payload?: unknown;
    ts?: number;
    sessionId?: string;
    callSite?: string;
    toolCall?: ToolCallInfo | ToolCallInfo[];
  }): TrackedRequestV2 {
    const now = typeof input.ts === "number" ? input.ts : Date.now();
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
    const state = this.sessionState(sessionId);

    const derivation = deriveCallSiteV2({
      payload: input.payload,
      callSite: input.callSite,
      toolCall: input.toolCall,
      now,
      previousTs: state.lastTs,
      previousCallSite: state.lastCallSite,
      timeWindowMs: this.timeWindowMs,
      taskAnchorBytes: this.taskAnchorBytes,
      systemHeadBytes: this.systemHeadBytes,
    });

    const payload = input.payload ?? null;
    const bytes = serializePayloadBytes(payload);
    const shape = derivePayloadShape(payload);
    const previous = state.lastByCallSite.get(derivation.callSite);

    state.lastByCallSite.set(derivation.callSite, { bytes, shape, ts: now });
    while (state.lastByCallSite.size > this.maxSites) {
      const oldest = state.lastByCallSite.keys().next();
      if (oldest.done) break;
      state.lastByCallSite.delete(oldest.value);
    }
    state.lastTs = now;
    state.lastCallSite = derivation.callSite;

    if (previous === undefined) {
      // 该 call site 首次出现：没有可比的历史 → 无分叉信息。
      return { callSite: derivation.callSite };
    }

    const analysis = analyzePrefix(previous.bytes, bytes);
    const appendOnly = isAppendExtension(previous.shape, shape);
    return {
      callSite: derivation.callSite,
      prefixBytes: analysis.prefixBytes,
      divergenceOffset: analysis.offset,
      // 累积式追加不是漂移 → 不给漂移信号（账本里也就不会有漂移 finding）。
      divergenceReason: appendOnly ? undefined : (analysis.reason ?? "unknown"),
      appendOnly,
    };
  }

  /** 取（必要时新建）某会话的追踪状态；会话数超限时淘汰最旧的。 */
  private sessionState(sessionId: string): SessionStateV2 {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const state: SessionStateV2 = {
      lastByCallSite: new Map<string, { bytes: Buffer; shape: PayloadShape; ts: number }>(),
      lastTs: undefined,
      lastCallSite: undefined,
    };
    this.sessions.set(sessionId, state);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    return state;
  }
}
