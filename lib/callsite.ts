/**
 * call site 归组 —— 归组键推断 + 相邻请求归组（无 IO）。
 *
 * 约定来源：
 * - call site 推断优先级：docs/04-设计方案.md §3.1 第 4 步
 *   ① 工具调用名 + 工具调用 id 前缀；② 请求体首 N 字节的稳定骨架 hash；
 *   ③ 会话内相邻请求的时间聚类。
 * - 「同 call site 相邻两次请求求最长公共前缀长度 L → 分叉字节偏移 = L」：docs/04 §3.1 第 5 步
 * - 归组键 callSite 字段：docs/04 §5 数据模型
 *
 * 本文件不做任何 IO，也不写文件：
 * - 归组键推断（deriveCallSite）是纯函数；
 * - `CallSiteTracker` 只在**内存**里保留每个 call site 的最近一次请求字节，
 *   用来算公共前缀 / 分叉偏移（字节串含明文，禁止落盘）。
 */
import { createHash } from "node:crypto";

import {
  analyzePrefix,
  canonicalizePayload,
  serializePayloadBytes,
  stableStringify,
  type PrefixAnalysis,
  type VolatileReason,
} from "./prefix.ts";

/** 工具调用信息（从 payload 或宿主上下文里拿到的宽松形态）。 */
export interface ToolCallInfo {
  /** 工具调用名（如 `read_file`）。 */
  name?: string;
  /** 工具调用 id（取前若干位做前缀）。 */
  id?: string;
}

/** 工具调用 id 取前几位做归组键前缀。 */
export const TOOL_CALL_ID_PREFIX_LENGTH = 8;

/** 骨架 hash 覆盖的字节数（请求体首 N 字节）。 */
export const DEFAULT_SKELETON_PREFIX_BYTES = 512;

/** 时间聚类窗口（毫秒）：相邻请求间隔在窗口内视为同一聚类。 */
export const DEFAULT_TIME_WINDOW_MS = 2000;

/** 骨架 hash 输出长度（十六进制字符数）。 */
const SKELETON_HASH_LENGTH = 16;

/**
 * 从请求 payload 里抽取工具调用信息。
 *
 * 支持两种常见形态：
 * - 顶层 `tools: [{ type: "function", function: { name } }]`（工具清单）；
 * - `messages[i].tool_calls: [{ id, function: { name } }]`（历史里的工具调用）。
 */
export function extractToolCallInfo(payload: unknown): ToolCallInfo[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return [];
  const source = payload as Record<string, unknown>;
  const found: ToolCallInfo[] = [];

  const push = (name: unknown, id: unknown): void => {
    if (typeof name !== "string" || name.length === 0) return;
    found.push({ name, id: typeof id === "string" && id.length > 0 ? id : undefined });
  };

  if (Array.isArray(source.tools)) {
    for (const entry of source.tools) {
      if (entry === null || typeof entry !== "object") continue;
      const tool = entry as Record<string, unknown>;
      const fn = tool.function;
      if (fn !== null && typeof fn === "object") {
        const func = fn as Record<string, unknown>;
        push(func.name, tool.id ?? func.id);
      } else {
        push(tool.name, tool.id);
      }
    }
  }

  if (Array.isArray(source.messages)) {
    for (const entry of source.messages) {
      if (entry === null || typeof entry !== "object") continue;
      const message = entry as Record<string, unknown>;
      const calls = message.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (call === null || typeof call !== "object") continue;
        const record = call as Record<string, unknown>;
        const fn = record.function;
        if (fn !== null && typeof fn === "object") {
          push((fn as Record<string, unknown>).name, record.id);
        } else {
          push(record.name, record.id);
        }
      }
    }
  }

  return found;
}

/** 归组键的推断来源（便于排查「为什么这两条请求归到一组」）。 */
export type CallSiteSource = "explicit" | "tool" | "skeleton" | "time";

/** 归组键推断结果（带来源，便于展示与排查）。 */
export interface CallSiteDerivation {
  /** 归组键。 */
  callSite: string;
  /** 推断来源（对应 docs/04 §3.1 第 4 步的优先级）。 */
  source: CallSiteSource;
}

/**
 * ① 工具调用名 + 工具调用 id 前缀。
 *
 * 形如 `tool:read_file:ab12cd34`；没有 id 时为 `tool:read_file`。
 * 多个工具调用时按名称排序后用 `+` 连接。
 */
export function deriveCallSiteFromToolCall(tools: readonly ToolCallInfo[]): string | null {
  const parts: string[] = [];
  for (const tool of tools) {
    const name = typeof tool.name === "string" ? tool.name.trim() : "";
    if (name.length === 0) continue;
    const id = typeof tool.id === "string" ? tool.id.trim() : "";
    parts.push(id.length > 0 ? `${name}:${id.slice(0, TOOL_CALL_ID_PREFIX_LENGTH)}` : name);
  }
  if (parts.length === 0) return null;
  parts.sort();
  return `tool:${parts.join("+")}`;
}

/**
 * ② 请求体首 N 字节的稳定骨架 hash。
 *
 * 先规范化（剔除易变字段、归一化易变值）→ 稳定序列化 → 取前 N 字节 → sha256。
 * 只留 hash，不留任何内容。
 */
export function deriveCallSiteFromSkeleton(
  payload: unknown,
  prefixBytes: number = DEFAULT_SKELETON_PREFIX_BYTES,
): string {
  const canonical = stableStringify(canonicalizePayload(payload));
  const head = Buffer.from(canonical, "utf-8").subarray(0, Math.max(0, prefixBytes));
  const digest = createHash("sha256").update(head).digest("hex").slice(0, SKELETON_HASH_LENGTH);
  return `skeleton:${digest}`;
}

/**
 * ③ 会话内相邻请求的时间聚类。
 *
 * 同一窗口内的请求共享一个键；窗口长度由 `windowMs` 决定。
 */
export function deriveCallSiteFromTime(now: number, windowMs: number = DEFAULT_TIME_WINDOW_MS): string {
  const window = windowMs > 0 ? windowMs : DEFAULT_TIME_WINDOW_MS;
  return `time:${Math.floor(now / window)}`;
}

/** 归组键推断的输入。 */
export interface CallSiteInput {
  /** provider 请求 payload（用于 ② 骨架 hash）。 */
  payload?: unknown;
  /** 显式指定的归组键（最高优先级，直接返回，不做任何推断）。 */
  callSite?: string;
  /** 工具调用信息（不给则从 payload 里抽）。 */
  toolCall?: ToolCallInfo | ToolCallInfo[];
  /** 当前请求时间（毫秒）。 */
  now?: number;
  /** 上一次请求的时间（毫秒），用于时间聚类判定。 */
  previousTs?: number;
  /** 上一次请求的归组键（时间聚类命中时沿用，保证同组键稳定）。 */
  previousCallSite?: string;
  /** 时间聚类窗口（毫秒）。 */
  timeWindowMs?: number;
  /** 骨架 hash 覆盖的字节数。 */
  skeletonPrefixBytes?: number;
}

/**
 * 推断归组键（docs/04 §3.1 第 4 步的三级优先级）。
 *
 * 优先级：显式传入 > ① 工具调用 > ② 骨架 hash > ③ 时间聚类。
 * 同一 call site 的连续请求必须得到**同一个键**（稳定）。
 */
export function deriveCallSiteDetailed(input: CallSiteInput): CallSiteDerivation {
  const explicit = typeof input.callSite === "string" ? input.callSite.trim() : "";
  if (explicit.length > 0) return { callSite: explicit, source: "explicit" };

  const provided = input.toolCall === undefined
    ? []
    : Array.isArray(input.toolCall)
      ? input.toolCall
      : [input.toolCall];
  const tools = provided.length > 0 ? provided : extractToolCallInfo(input.payload);
  const fromTool = deriveCallSiteFromToolCall(tools);
  if (fromTool !== null) return { callSite: fromTool, source: "tool" };

  if (input.payload !== undefined && input.payload !== null) {
    return {
      callSite: deriveCallSiteFromSkeleton(input.payload, input.skeletonPrefixBytes),
      source: "skeleton",
    };
  }

  const now = typeof input.now === "number" ? input.now : Date.now();
  const windowMs = input.timeWindowMs ?? DEFAULT_TIME_WINDOW_MS;
  const previousTs = input.previousTs;
  if (
    typeof previousTs === "number" &&
    now - previousTs <= windowMs &&
    typeof input.previousCallSite === "string" &&
    input.previousCallSite.length > 0
  ) {
    // 时间聚类：与上一请求同窗 → 沿用上一请求的归组键（键保持稳定）。
    return { callSite: input.previousCallSite, source: "time" };
  }
  return { callSite: deriveCallSiteFromTime(now, windowMs), source: "time" };
}

/** 推断归组键（只要键，不要来源）。 */
export function deriveCallSite(input: CallSiteInput): string {
  return deriveCallSiteDetailed(input).callSite;
}

/** 一个归组（同 call site 的连续请求）。 */
export interface CallSiteGroup<T> {
  /** 归组键。 */
  callSite: string;
  /** 组内请求（保持出现顺序）。 */
  requests: T[];
}

/**
 * 按归组键把请求分组：**相邻且同键**才归到同一组。
 *
 * 出现顺序保持不变；键变化即开新组（同一键可以出现多次，属于不同的组）。
 */
export function groupByCallSite<T extends { callSite: string }>(
  requests: readonly T[],
): CallSiteGroup<T>[] {
  const groups: CallSiteGroup<T>[] = [];
  for (const request of requests) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.callSite === request.callSite) {
      last.requests.push(request);
      continue;
    }
    groups.push({ callSite: request.callSite, requests: [request] });
  }
  return groups;
}

/** 追踪器的配置。 */
export interface CallSiteTrackerOptions {
  /** 最多保留多少个 call site 的最近请求字节（超出后淘汰最旧的）。 */
  maxSites?: number;
  /** 最多保留多少个会话的追踪状态（超出后淘汰最旧的）。 */
  maxSessions?: number;
  /** 时间聚类窗口（毫秒）。 */
  timeWindowMs?: number;
  /** 骨架 hash 覆盖的字节数。 */
  skeletonPrefixBytes?: number;
}

/** 一次请求的归组与分叉分析结果。 */
export interface TrackedRequest {
  /** 归组键。 */
  callSite: string;
  /** 与上一请求（同 call site）的公共前缀字节数；该 call site 首次出现时为 undefined。 */
  prefixBytes?: number;
  /** 分叉字节偏移（= prefixBytes）。 */
  divergenceOffset?: number;
  /** 分叉点附近是否易变内容。 */
  volatile: boolean;
  /** 易变内容类型。 */
  divergenceReason?: VolatileReason;
}

/** 一个会话内的追踪状态（按会话隔离，避免跨会话比前缀）。 */
interface SessionState {
  /** 每个 call site 最近一次请求的字节串。 */
  readonly lastByCallSite: Map<string, { bytes: Buffer; ts: number }>;
  /** 上一次请求的时间（毫秒）。 */
  lastTs: number | undefined;
  /** 上一次请求的归组键。 */
  lastCallSite: string | undefined;
}

/**
 * 内存态的 call site 追踪器：给每次请求算出归组键，并与同 call site 的上一请求比前缀。
 *
 * 只在内存里保留**最近一次**请求的字节串（含明文，仅用于内存比较，禁止落盘）；
 * 超过 `maxSites` 个 call site 后淘汰最旧的一个。会话之间互相隔离。
 */
export class CallSiteTracker {
  private readonly sessions = new Map<string, SessionState>();
  private readonly maxSites: number;
  private readonly maxSessions: number;
  private readonly timeWindowMs: number;
  private readonly skeletonPrefixBytes: number | undefined;

  constructor(options: CallSiteTrackerOptions = {}) {
    this.maxSites = options.maxSites ?? 64;
    this.maxSessions = options.maxSessions ?? 8;
    this.timeWindowMs = options.timeWindowMs ?? DEFAULT_TIME_WINDOW_MS;
    this.skeletonPrefixBytes = options.skeletonPrefixBytes;
  }

  /** 处理一次请求：算出归组键，并与同 call site 的上一请求求公共前缀 / 分叉偏移。 */
  observe(input: {
    payload?: unknown;
    ts?: number;
    sessionId?: string;
    callSite?: string;
    toolCall?: ToolCallInfo | ToolCallInfo[];
  }): TrackedRequest {
    const now = typeof input.ts === "number" ? input.ts : Date.now();
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
    const state = this.sessionState(sessionId);

    const derivation = deriveCallSiteDetailed({
      payload: input.payload,
      callSite: input.callSite,
      toolCall: input.toolCall,
      now,
      previousTs: state.lastTs,
      previousCallSite: state.lastCallSite,
      timeWindowMs: this.timeWindowMs,
      skeletonPrefixBytes: this.skeletonPrefixBytes,
    });

    const bytes = serializePayloadBytes(input.payload ?? null);
    const previous = state.lastByCallSite.get(derivation.callSite);
    const analysis: PrefixAnalysis | null =
      previous === undefined ? null : analyzePrefix(previous.bytes, bytes);

    state.lastByCallSite.set(derivation.callSite, { bytes, ts: now });
    while (state.lastByCallSite.size > this.maxSites) {
      const oldest = state.lastByCallSite.keys().next();
      if (oldest.done) break;
      state.lastByCallSite.delete(oldest.value);
    }
    state.lastTs = now;
    state.lastCallSite = derivation.callSite;

    if (analysis === null) {
      return { callSite: derivation.callSite, volatile: false };
    }
    return {
      callSite: derivation.callSite,
      prefixBytes: analysis.prefixBytes,
      divergenceOffset: analysis.offset,
      volatile: analysis.volatile,
      ...(analysis.reason ? { divergenceReason: analysis.reason } : {}),
    };
  }

  /** 取（必要时新建）某会话的追踪状态；会话数超限时淘汰最旧的。 */
  private sessionState(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const state: SessionState = {
      lastByCallSite: new Map<string, { bytes: Buffer; ts: number }>(),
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
