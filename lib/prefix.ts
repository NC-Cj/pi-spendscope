/**
 * 请求捕获与规范化 —— 前缀指纹 / 明文隔离 / 公共前缀与分叉定位（纯函数，无 IO）。
 *
 * 约定来源：
 * - 规范化 + 前缀指纹算法：docs/04-设计方案.md §3.1「前缀指纹与分叉定位」
 * - 公共前缀字节数 L、分叉字节偏移、易变内容分类：docs/04 §3.1 第 5 步（T-006）
 * - 归组键 callSite / prefixBytes 字段：docs/04 §5 数据模型
 * - 数据模型字段（requestHash）：docs/04 §5
 * - 捕获模式与明文隔离：docs/04 §7「安全与隐私」
 *   （默认只保留指纹 + 归一化后的骨架片段，默认截断 200 字节；
 *     `/capture off|hash|full` 控制，`full` 必须明示「将保留请求体片段」）
 *
 * 【明文隔离的核心口径】
 * - `canonicalizePayload` 保留**内容**（内容不同 → 哈希不同），
 *   只处理「不影响缓存的字段」与「易变内容」：
 *   · 字段名可判定为易变的（时间戳 / 追踪 id / 随机 id / stream 开关）→ 直接剔除；
 *   · 值本身是易变形态的（ISO 时间戳串、UUID 串）→ 归一化为固定占位符，
 *     键名不规整时也能让两条只差时间戳的 payload 规范化后完全相同。
 * - `skeletonize` 产出**不含任何内容**的结构骨架（字符串一律替换为 `<str>`），
 *   指纹模式（hash）写进账本的片段只来自骨架 → 账本里不可能出现 prompt 片段。
 * - `full` 模式才允许写入内容片段，并在事件上打 `containsPlaintext: true` 标记，
 *   供后续 UI 明示用（本任务只落标记，不做 UI）。
 *
 * 本文件不依赖 Pi 运行时，也不做任何 IO：可在无 Pi 环境下单测。
 */
import { createHash } from "node:crypto";

/** 捕获模式：`off` 不捕获；`hash` 只留指纹 + 骨架片段（默认）；`full` 才允许留内容片段。 */
export type CaptureMode = "off" | "hash" | "full";

/** 全部合法捕获模式（顺序即默认优先级）。 */
export const CAPTURE_MODES = ["off", "hash", "full"] as const;

/** 默认捕获模式：只留指纹，不留明文。 */
export const DEFAULT_CAPTURE_MODE: CaptureMode = "hash";

/** 捕获模式的环境变量名（`/capture` 命令本体留给后续任务）。 */
export const CAPTURE_MODE_ENV = "PI_SPENDSCOPE_CAPTURE";

/** 片段默认截断字节数（docs/04 §7：默认 200 字节）。 */
export const DEFAULT_SNIPPET_BYTES = 200;

/** 易变内容归一化后的占位符。 */
export const VOLATILE_PLACEHOLDER = "<volatile>";

/** 骨架里各类值的占位符（不含任何内容）。 */
export const SKELETON_PLACEHOLDER = {
  string: "<str>",
  number: "<num>",
  boolean: "<bool>",
  null: "<null>",
  other: "<other>",
} as const;

/**
 * 剔除的字段名（精确匹配，忽略大小写）：
 * - 结构开关：`stream` / `stream_options`（是否流式与缓存命中无关）
 * - 时间戳类：`timestamp` / `created_at` / `ts` / `time` / `date` …
 * - 追踪 id 类：`trace_id` / `request_id` / `x-request-id` …
 * - 随机 id 类：`id` / `uuid` / `nonce` …
 */
const DROPPED_KEYS = new Set([
  "stream",
  "stream_options",
  "timestamp",
  "timestamps",
  "created_at",
  "createdat",
  "created",
  "ts",
  "time",
  "date",
  "id",
  "uuid",
  "guid",
  "nonce",
  "trace_id",
  "traceid",
  "request_id",
  "requestid",
  "x-request-id",
  "x_request_id",
  "x-amzn-trace-id",
  "x_amzn_trace_id",
]);

/** 字段名看起来像易变字段（时间戳后缀 / 追踪 id 后缀 / 随机 id）。 */
const VOLATILE_KEY_PATTERNS: RegExp[] = [
  /(^|[_-])(timestamp|ts|time|date)$/i,
  /_at$/i,
  /(^|[_-])(trace|request|response|session|span|message)[_-]?id$/i,
  /^(uuid|guid|nonce|random_?id)$/i,
];

/** 字段名是否属于「不影响缓存的易变字段」。 */
export function isVolatileKey(key: string): boolean {
  if (DROPPED_KEYS.has(key.toLowerCase())) return true;
  return VOLATILE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** 整个字符串就是 ISO-8601 时间戳（日期也算）→ 视为易变内容。 */
const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** 整个字符串就是 UUID → 视为易变内容。 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 字符串内容本身是否易变（与键名无关的兜底规则）。 */
export function isVolatileString(value: string): boolean {
  return ISO_DATETIME.test(value) || UUID_RE.test(value);
}

/** 深度排序对象键（用于稳定序列化；数组保持原顺序）。 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const child = source[key];
      if (child === undefined) continue;
      out[key] = sortKeysDeep(child);
    }
    return out;
  }
  return value;
}

/**
 * 稳定序列化：递归按键排序后 `JSON.stringify`（无空格）。
 *
 * 用途：哈希输入与「规范化后完全相同」的判定（docs/04 §3.1 第 2 步）。
 * 与 `canonicalizePayload` 分工不同：本函数**只**稳定化键序，不改内容。
 */
export function stableStringify(value: unknown): string {
  const text = JSON.stringify(sortKeysDeep(value));
  return text === undefined ? "null" : text;
}

/** 规范化单个值（递归）。 */
function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return isVolatileString(value) ? VOLATILE_PLACEHOLDER : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      // 易变字段直接剔除（字段名可判定时）。
      if (isVolatileKey(key)) continue;
      const child = source[key];
      if (child === undefined) continue;
      out[key] = canonicalizeValue(child);
    }
    return out;
  }
  return null;
}

/**
 * 规范化请求 payload（可比较的稳定表示）。
 *
 * 规则（docs/04 §3.1 第 1 步）：
 * 1. 剔除不影响缓存的字段：`stream` / `stream_options`、时间戳类字段
 *    （`timestamp` / `created_at` / `ts` / `time` / `date` …）、追踪 id 类字段
 *    （`trace_id` / `request_id` / `x-request-id` …）、随机 id 类字段
 *    （`id` / `uuid` / `nonce` …）；
 * 2. 易变**内容**归一化：值本身是 ISO 时间戳串或 UUID 串时替换为固定占位符
 *    （而不是简单丢弃）→ 两条仅时间戳不同的 payload 规范化后完全相同；
 * 3. 键序稳定化由 `stableStringify` 兜底（本函数保持插入序，序列化时排序）。
 *
 * 注意：本函数**保留内容**（内容不同 → 规范化结果不同 → 哈希不同）；
 * 不含内容的骨架见 `skeletonize`。
 */
export function canonicalizePayload(payload: unknown): unknown {
  return canonicalizeValue(payload);
}

/**
 * 骨架化：把内容全部替换成类型占位符，只保留结构（键名 / 数组形状）。
 *
 * 指纹模式（hash）写进账本的片段只来自骨架 → 账本里不可能出现 prompt 明文。
 */
export function skeletonize(value: unknown): unknown {
  if (value === null) return SKELETON_PLACEHOLDER.null;
  if (typeof value === "string") return SKELETON_PLACEHOLDER.string;
  if (typeof value === "number") return SKELETON_PLACEHOLDER.number;
  if (typeof value === "boolean") return SKELETON_PLACEHOLDER.boolean;
  if (typeof value === "bigint") return SKELETON_PLACEHOLDER.number;
  if (Array.isArray(value)) return value.map(skeletonize);
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = skeletonize(source[key]);
    }
    return out;
  }
  return SKELETON_PLACEHOLDER.other;
}

/** 对**已规范化**的表示求哈希（避免重复规范化）。 */
export function hashCanonical(canonical: unknown): string {
  const digest = createHash("sha256").update(stableStringify(canonical), "utf-8").digest("hex");
  return `sha256:${digest}`;
}

/**
 * 请求体指纹：`sha256(稳定序列化的规范化 payload)`。
 *
 * 相同 payload → 相同哈希；内容不同 → 哈希不同；仅时间戳/追踪 id 不同 → 哈希相同。
 */
export function requestHash(payload: unknown): string {
  return hashCanonical(canonicalizePayload(payload));
}

/** 按字节截断（不切断多字节字符）。 */
function truncateBytes(
  text: string,
  maxBytes: number,
): { text: string; bytes: number; truncated: boolean } {
  const buffer = Buffer.from(text, "utf-8");
  if (buffer.length <= maxBytes) {
    return { text, bytes: buffer.length, truncated: false };
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let decoded = decoder.decode(buffer.subarray(0, maxBytes));
  // 截断可能切在多字节字符中间 → 丢掉尾部的不完整字符。
  if (decoded.endsWith("�")) decoded = decoded.slice(0, -1);
  return { text: decoded, bytes: Buffer.byteLength(decoded, "utf-8"), truncated: true };
}

/** 指纹结果：哈希 + 可选片段。 */
export interface CaptureFingerprint {
  /** 请求体指纹（`sha256:<hex>`）。 */
  hash: string;
  /** 片段（≤ maxBytes 字节）；来自归一化后的稳定骨架，不含内容明文。 */
  snippet: string;
  /** 片段实际字节数。 */
  bytes: number;
  /** 片段是否被截断。 */
  truncated: boolean;
}

/**
 * 指纹模式下的哈希 + 骨架片段。
 *
 * 片段来自**归一化后**的稳定骨架（结构可见、内容不可见），默认截断 200 字节。
 */
export function hashPrefix(
  payload: unknown,
  maxBytes: number = DEFAULT_SNIPPET_BYTES,
): CaptureFingerprint {
  const canonical = canonicalizePayload(payload);
  const hash = hashCanonical(canonical);
  const snippet = truncateBytes(stableStringify(skeletonize(canonical)), maxBytes);
  return { hash, snippet: snippet.text, bytes: snippet.bytes, truncated: snippet.truncated };
}

/**
 * 内容片段（`full` 模式用）：来自**归一化后**的 payload，可能含明文。
 */
export function contentSnippet(
  payload: unknown,
  maxBytes: number = DEFAULT_SNIPPET_BYTES,
): { snippet: string; bytes: number; truncated: boolean } {
  const canonical = canonicalizePayload(payload);
  const clipped = truncateBytes(stableStringify(canonical), maxBytes);
  return { snippet: clipped.text, bytes: clipped.bytes, truncated: clipped.truncated };
}

/** 是否是合法捕获模式。 */
export function isCaptureMode(value: unknown): value is CaptureMode {
  return typeof value === "string" && (CAPTURE_MODES as readonly string[]).includes(value);
}

/**
 * 解析捕获模式：环境变量 `PI_SPENDSCOPE_CAPTURE`（off|hash|full），缺省或非法 → `hash`。
 *
 * 默认必须是 `hash`（只留指纹，不留明文）。
 */
export function resolveCaptureMode(
  env: Record<string, string | undefined> = process.env,
): CaptureMode {
  const raw = env[CAPTURE_MODE_ENV];
  if (typeof raw !== "string") return DEFAULT_CAPTURE_MODE;
  const normalized = raw.trim().toLowerCase();
  return isCaptureMode(normalized) ? normalized : DEFAULT_CAPTURE_MODE;
}

/* ------------------------------------------------------------------ *
 * 以下为 T-006：公共前缀 / 分叉偏移 / 易变内容分类（T-006）
 * ------------------------------------------------------------------ */

/**
 * 是否允许保存**内容片段**（可能含明文）。
 *
 * 只有 `full` 模式才允许；`hash`（默认）只存指纹与**不含内容的骨架**片段，
 * `off` 什么都不存。捕获事件写入路径必须遵守这个判定（见 lib/collector.ts）。
 */
export function allowsSnippet(mode: CaptureMode): boolean {
  return mode === "full";
}

/** 易变内容分类：分叉点附近的内容是不是「每次都会变」的东西。 */
export type VolatileReason =
  | "timestamp"
  | "uuid"
  | "absolute-path"
  | "autoincrement"
  | "unknown";

/** ISO 时间戳（日期时间 / 日期均可）。 */
const TIMESTAMP_PATTERN =
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/;

/** UUID（含无连字符的 32 位形态）。 */
const UUID_PATTERN =
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\b/i;

/** 绝对路径：Windows 盘符路径（C:\...）或 POSIX 绝对路径（/a/b）。 */
const ABSOLUTE_PATH_PATTERN =
  /(?:[A-Za-z]:\\[^ \t\r\n"'<>|]*|(?<![:\w])\/(?:[^\s"'<>|:*?\\/]+\/)+[^\s"'<>|:*?\\]*)/;

/** 自增 id：id / seq / revision / index … 形态的递增编号，或 `name_123` 形态。 */
const AUTOINCREMENT_PATTERN =
  /(?:\b(?:ids?|seqno|seq|serial|revision|rev|num|number|index|counter)[-_=:]?\d+\b|(?:[A-Za-z][A-Za-z0-9]*[-_])+(?:ids?|seqno|seq|serial|revision|rev|num|number|index|counter)[-_=:]?\d+\b|(?:[A-Za-z][A-Za-z0-9]*[-_])\d{2,}\b)/i;

/** 认不出来的 id（长随机串）：归为 unknown。 */
const UNKNOWN_ID_PATTERN =
  /\b(?=[A-Za-z0-9_-]{16,}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}\b/;

/** 易变内容识别规则（按优先级排列，先匹配到的胜出）。 */
const VOLATILE_RULES: { reason: VolatileReason; pattern: RegExp }[] = [
  { reason: "timestamp", pattern: TIMESTAMP_PATTERN },
  { reason: "uuid", pattern: UUID_PATTERN },
  { reason: "absolute-path", pattern: ABSOLUTE_PATH_PATTERN },
  { reason: "autoincrement", pattern: AUTOINCREMENT_PATTERN },
  { reason: "unknown", pattern: UNKNOWN_ID_PATTERN },
];

/**
 * 判断一段文本里是否含易变内容（时间戳 / uuid / 绝对路径 / 自增 id）。
 *
 * 返回的 reason 是**第一个命中的类型**；都没命中时 `volatile` 为 false 且不带 reason。
 */
export function classifyVolatile(text: string): { volatile: boolean; reason?: VolatileReason } {
  if (typeof text !== "string" || text.length === 0) return { volatile: false };
  for (const rule of VOLATILE_RULES) {
    if (rule.pattern.test(text)) return { volatile: true, reason: rule.reason };
  }
  return { volatile: false };
}

/**
 * 请求体的**原始**稳定字节（键排序 + JSON.stringify，不做易变归一化）。
 *
 * 用途：内存中的公共前缀 / 分叉定位（缓存前缀就发生在真实请求字节上，
 * 所以这里不能剔除时间戳等易变字段，否则看不到分叉点）。
 *
 * ⚠ 该字节串含明文，**只能用于内存比较**，不得写进账本
 * （hash 模式只写偏移量与易变分类结果，见 lib/collector.ts）。
 */
export function serializePayloadBytes(payload: unknown): Buffer {
  return Buffer.from(stableStringify(payload), "utf-8");
}

/** 最长公共前缀的字节数（UTF-8 字节语义，不是 JS 字符数）。 */
export function longestCommonPrefixBytes(a: string, b: string): number {
  return longestCommonPrefixBytesOfBuffers(
    Buffer.from(a, "utf-8"),
    Buffer.from(b, "utf-8"),
  );
}

/** 最长公共前缀的字节数（两个字节串）。 */
export function longestCommonPrefixBytesOfBuffers(a: Buffer, b: Buffer): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

/** 分叉定位结果。 */
export interface Divergence {
  /** 最长公共前缀的字节数（= 分叉字节偏移）。 */
  prefixBytes: number;
  /** 首个差异字节的位置（= prefixBytes）。 */
  offset: number;
  /** 上一请求在该位置的字节；上一请求已结束（是前缀）时为 undefined。 */
  prevByte?: number;
  /** 当前请求在该位置的字节；当前请求已结束（是前缀）时为 undefined。 */
  currByte?: number;
  /** 两个字节串完全相同（没有分叉）。 */
  identical: boolean;
}

/**
 * 定位两条请求字节串的首个差异字节。
 *
 * 一侧是另一侧的前缀时（长度不同）也能正确给出：
 * offset = 较短一方的长度，缺失侧的字节为 undefined。
 */
export function findDivergence(prevBytes: Buffer, currBytes: Buffer): Divergence {
  const prefixBytes = longestCommonPrefixBytesOfBuffers(prevBytes, currBytes);
  const prevByte = prefixBytes < prevBytes.length ? prevBytes[prefixBytes] : undefined;
  const currByte = prefixBytes < currBytes.length ? currBytes[prefixBytes] : undefined;
  return {
    prefixBytes,
    offset: prefixBytes,
    prevByte,
    currByte,
    identical: prevBytes.length === currBytes.length && prefixBytes === prevBytes.length,
  };
}

/** 分叉点前后用于判断易变内容的上下文字节数（docs/04 §3.1 第 5 步：各取前后 80 字节）。 */
export const DEFAULT_DIVERGENCE_CONTEXT_BYTES = 80;

/** 公共前缀分析结果：在分叉定位之上追加「是否易变内容」的判定。 */
export interface PrefixAnalysis extends Divergence {
  /** 分叉点附近是否由易变内容引起。 */
  volatile: boolean;
  /** 易变内容类型（volatile 为 true 时给出）。 */
  reason?: VolatileReason;
}

/**
 * 公共前缀分析：求最长公共前缀字节数 L，并判断分叉点附近是不是易变内容。
 *
 * 注意：返回结果**不含**任何上下文原文（上下文只在函数内部用于分类），
 * 因此可以安全地写进账本（hash 模式也只写 offset / reason 这类结果）。
 */
export function analyzePrefix(
  prevBytes: Buffer,
  currBytes: Buffer,
  options: { contextBytes?: number } = {},
): PrefixAnalysis {
  const divergence = findDivergence(prevBytes, currBytes);
  const contextBytes = options.contextBytes ?? DEFAULT_DIVERGENCE_CONTEXT_BYTES;
  const start = Math.max(0, divergence.offset - contextBytes);
  const end = divergence.offset + contextBytes;
  // 当前请求没有内容时（例如它是上一请求的前缀），退回看上一请求的上下文。
  const source = currBytes.length > divergence.offset ? currBytes : prevBytes;
  const window = source.subarray(start, Math.min(end, source.length));
  const verdict = classifyVolatile(window.toString("utf-8"));
  return {
    ...divergence,
    volatile: verdict.volatile,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
  };
}
