/**
 * `/verify` 命令 —— L1 确定性比对的**命令入口**（薄壳：读账本 → 选对照记录 → L1 比对 → 输出文案）。
 *
 * 约定来源：
 * - L1 语义与差异模型：lib/verify.ts（只读，纯函数，零 IO、零网络）
 * - 账本读取：lib/ledger-store.ts（resolveLedgerFile + readSpendEvents）
 * - 命令规划：docs/04 §4（`/verify <id>` 本期**只做 L1**；回放 / 盲评 A/B / decisions.jsonl 未实现）
 *
 * 【本命令做什么】
 * `/verify <id>` 把账本里的一条**捕获记录**（kind="capture"）与**同 call site 的前序捕获记录**
 * 做一次 L1 确定性比对，并逐项展示结果：
 * - **请求结构维度**：比对两条记录的**归一化骨架**（hash 模式：结构可见、内容不可见）；
 * - **缓存结构维度**：比对**请求体指纹**（stablePrefixFingerprint ← 账本字段 requestHash）。
 *
 * 结论只有三种：一致 / 不一致（列出具体差异字段）/ 无法判定（证据不足，不下断言）。
 *
 * 【为什么账本侧只有这两个维度】
 * 账本里的 capture 事件**不落工具调用参数**（只落 requestHash / 骨架片段 / callSite / 分叉信息），
 * 所以 L1 的「工具调用参数」维度在这里以「捕获记录的归一化骨架」代替，
 * 「缓存结构」维度以「规范化请求体指纹」代替 —— 两者都是 lib/verify.ts 里的纯函数比对。
 *
 * 【硬约束】
 * - **纯本地**：只读账本；lib/verify.ts 的 L1 恒不调用传输钩子（外呼恒为 0 次）；
 * - **不回放、不盲评、不写 decisions.jsonl**（本期未实现，docs/04 §45）；
 * - **不展示请求明文**：只输出字段名与差异摘要（值一律摘要化，字符串不展开原文）。
 */
import type { SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  compareRequestEvidence,
  type Difference,
  type EvidenceComparison,
  type L1Verdict,
  type StructureSnippet,
} from "../lib/verify.ts";

/** 命令名（Pi 侧以 `/verify` 调用）。 */
export const VERIFY_COMMAND_NAME = "verify";

/** 命令描述（出现在斜杠命令补全里）。 */
export const VERIFY_COMMAND_DESCRIPTION =
  "L1 确定性比对：/verify <id> 比对某条捕获记录与同 call site 前序记录（目录估算口径；纯本地，不发起外呼）";

/** 候选 id 最多展示几条（无参数 / 未找到 id 时用）。 */
export const VERIFY_CANDIDATE_LIMIT = 5;

/* ------------------------------------------------------------------ *
 * 数据模型
 * ------------------------------------------------------------------ */

/** 一条可验证的捕获记录（账本里的 kind="capture" 事件）。 */
export interface VerifiableRecord {
  /** 原始账本事件。 */
  event: SpendEvent;
  /** 消息 id（`/verify` 可用的 id 之一）。 */
  messageId: string;
  /** 请求体指纹（规范化 payload 的 sha256）。 */
  requestHash?: string;
  /** 归组键（call site）：决定「同 call site 的前序记录」这条对照规则。 */
  callSite?: string;
  /** 所属会话 id。 */
  sessionId: string;
}

/** 查 id 的结果。 */
export type VerifyLookup =
  | { status: "found"; record: VerifiableRecord; fingerprintMatches: number }
  | { status: "ambiguous"; matches: readonly VerifiableRecord[] }
  | { status: "not-found" };

/** `/verify` 的输入（全部可注入，便于单测）。 */
export interface VerifyCommandInput {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 斜杠命令参数（`<id>`；空串 = 列出候选 id）。 */
  args?: string;
  /** 当前会话 id（用于优先选同会话的前序对照记录）。 */
  sessionId?: string;
  /** 直接注入账本事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
}

/** `/verify` 的结果。 */
export interface VerifyCommandReport {
  /** 输出文案。 */
  text: string;
  /** L1 结论（未找到 id / 证据不足时为 undefined）。 */
  verdict?: L1Verdict;
  /** 全部差异（工具结构维度 + 缓存结构维度）。 */
  differences: readonly Difference[];
  /** 是否完成了一次实际比对（false = 未找到 id / 证据不足 / id 有歧义）。 */
  ok: boolean;
}

/* ------------------------------------------------------------------ *
 * 取数
 * ------------------------------------------------------------------ */

/** 读账本；失败（文件损坏、权限问题等）退化为空账本，不抛错。 */
function readLedgerEvents(input: VerifyCommandInput): readonly SpendEvent[] {
  try {
    return readSpendEvents(resolveLedgerFile({ cwd: input.cwd, env: input.env }));
  } catch {
    return [];
  }
}

/** 从账本事件里挑出可验证的捕获记录（保持账本顺序 = 时间顺序）。 */
export function collectVerifiableRecords(
  events: readonly SpendEvent[],
): VerifiableRecord[] {
  const records: VerifiableRecord[] = [];
  for (const event of events) {
    if (event.kind !== "capture") continue;
    const record: VerifiableRecord = {
      event,
      messageId: event.messageId,
      sessionId: event.sessionId,
    };
    if (typeof event.requestHash === "string" && event.requestHash.length > 0) {
      record.requestHash = event.requestHash;
    }
    if (typeof event.callSite === "string" && event.callSite.length > 0) {
      record.callSite = event.callSite;
    }
    records.push(record);
  }
  return records;
}

/** 解析 `<id>` 参数：取首个非空白 token；空串 → undefined（= 列出候选 id）。 */
export function parseVerifyId(args: string | undefined): string | undefined {
  const raw = typeof args === "string" ? args.trim() : "";
  if (raw.length === 0) return undefined;
  const first = raw.split(/\s+/)[0] ?? "";
  return first.length === 0 ? undefined : first;
}

/**
 * 按 id 定位记录。
 *
 * 优先级：
 * 1. `messageId` 精确匹配；
 * 2. `requestHash` 精确匹配（同一请求可能重复出现 → 取最近一条，并回带命中条数）；
 * 3. `requestHash` 前缀匹配（唯一命中才算数；多命中 → 歧义，让用户改用 messageId）。
 */
export function findRecordById(
  records: readonly VerifiableRecord[],
  id: string,
): VerifyLookup {
  const byMessageId = records.filter((record) => record.messageId === id);
  if (byMessageId.length > 0) {
    return { status: "found", record: byMessageId[byMessageId.length - 1]!, fingerprintMatches: 1 };
  }

  const byHash = records.filter((record) => record.requestHash === id);
  if (byHash.length > 0) {
    return {
      status: "found",
      record: byHash[byHash.length - 1]!,
      fingerprintMatches: byHash.length,
    };
  }

  const byPrefix = records.filter(
    (record) => record.requestHash !== undefined && record.requestHash.startsWith(id),
  );
  if (byPrefix.length === 1) {
    return { status: "found", record: byPrefix[0]!, fingerprintMatches: 1 };
  }
  if (byPrefix.length > 1) {
    return { status: "ambiguous", matches: byPrefix };
  }
  return { status: "not-found" };
}

/**
 * 找对照记录：同 call site 的**最近一条前序**捕获记录。
 *
 * 优先同会话（同会话内的 call site 归组才有公共前缀语义）；
 * 同会话没有则退化为同 call site 的跨会话前序记录。
 * 没有 callSite（无归组信息）时不做对照 —— 证据不足就不下断言。
 */
export function findBaselineRecord(
  records: readonly VerifiableRecord[],
  target: VerifiableRecord,
): VerifiableRecord | undefined {
  if (target.callSite === undefined) return undefined;
  const targetIndex = records.indexOf(target);
  if (targetIndex < 0) return undefined;

  let crossSession: VerifiableRecord | undefined;
  for (let index = targetIndex - 1; index >= 0; index -= 1) {
    const candidate = records[index];
    if (candidate === undefined || candidate.callSite !== target.callSite) continue;
    if (candidate.sessionId === target.sessionId) return candidate;
    if (crossSession === undefined) crossSession = candidate;
  }
  return crossSession;
}

/* ------------------------------------------------------------------ *
 * 样本构造（账本 → L1 样本）
 * ------------------------------------------------------------------ */

/** 骨架片段的可用性（不可用时带原因，用于文案说明）。 */
export type SnippetAvailability =
  | { ok: true; snippet: StructureSnippet }
  | { ok: false; reason: string };

/**
 * 从捕获记录取「请求结构」样本（归一化骨架片段）。
 *
 * 只用 **hash 模式**的归一化骨架片段（结构可见、内容不可见）：
 * - `full` 模式的片段含明文 → **不解析、不展示**（只报原因）；
 * - 片段被截断 / 不是对象 → 片段本身仍可做**字节级**比对（见 lib/verify.ts 的
 *   `compareStructureSnippets`），此处只负责「能不能拿到片段」。
 */
export function structureSnippetOf(record: VerifiableRecord): SnippetAvailability {
  const event = record.event;
  if (event.containsPlaintext === true) {
    return { ok: false, reason: "该记录的片段含明文，不做结构比对" };
  }
  if (event.captureMode !== "hash") {
    return {
      ok: false,
      reason:
        event.captureMode === undefined
          ? "该记录没有捕获模式字段"
          : `捕获模式为 ${event.captureMode}（非 hash，不做结构比对）`,
    };
  }
  const snippet = event.prefixSnippet;
  if (typeof snippet !== "string" || snippet.length === 0) {
    return { ok: false, reason: "账本里没有骨架片段" };
  }
  return { ok: true, snippet: { text: snippet } };
}

/* ------------------------------------------------------------------ *
 * 文案
 * ------------------------------------------------------------------ */

/** 命令输出头（金额口径统一标「目录估算」）。 */
const HEADER = "pi-spendscope · /verify（L1 确定性比对，目录估算）";

/** 指纹摘要（不展开全文）。 */
function shortHash(hash: string | undefined): string {
  if (hash === undefined) return "（无）";
  return hash.length > 18 ? `${hash.slice(0, 18)}…` : hash;
}

/**
 * 值的摘要（**不展开字符串内容**，防止请求明文外泄）。
 *
 * - 字符串：一律只给长度（骨架占位符 `<str>` 之类例外，原样展示）；
 * - 数组 / 对象：只给元素个数 / 字段数。
 */
export function summarizeValue(value: unknown): string {
  if (value === undefined) return "（缺省）";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    if (/^sha256:[0-9a-f]{8,}$/.test(value)) return `${value.slice(0, 18)}…`;
    if (/^<[^>]*>$/.test(value)) return value;
    return `字符串（${value.length} 字符，内容不展示）`;
  }
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === "object") {
    return `对象（${Object.keys(value as Record<string, unknown>).length} 个字段）`;
  }
  return String(value);
}

/** 差异路径 → 展示用字段名（去掉 lib/verify.ts 的内部路径前缀）。 */
export function differenceFieldName(path: string): string {
  const structurePrefix = "toolCalls[0].arguments.";
  if (path.startsWith(structurePrefix)) return path.slice(structurePrefix.length);
  if (path === "stablePrefixFingerprint") return "stablePrefixFingerprint（requestHash）";
  return path;
}

/**
 * 总体结论文案。
 *
 * - `inconclusive` → **证据不足**（与「未比对（无数据）」是两态，不下断言）；
 * - 指纹相同 → 一致；
 * - 指纹不同但可比结构一致 → 「结构一致、指纹不同（易变字段差异）」；
 * - 其余 → 不一致（N 处差异）。
 */
function conclusionText(comparison: EvidenceComparison): string {
  if (comparison.verdict === "inconclusive") {
    return "证据不足（inconclusive，不下断言）";
  }
  if (comparison.verdict === "equivalent") return "一致";
  if (
    comparison.fingerprintComparable &&
    !comparison.fingerprintSame &&
    comparison.structure.compared &&
    comparison.structure.verdict === "equivalent"
  ) {
    return "结构一致、指纹不同（易变字段差异）";
  }
  return `不一致（${comparison.differences.length} 处差异）`;
}

/** 「请求结构」维度文案。 */
function structureStatusText(
  comparison: EvidenceComparison,
  reason: string | undefined,
): string {
  const structure = comparison.structure;
  if (comparison.fingerprintSame) return "一致（同一请求指纹）";
  if (!structure.compared) {
    return `未比对（无数据）：${reason ?? "两侧均未提供可比对的骨架片段"}`;
  }
  if (structure.verdict === "equivalent") {
    return structure.truncated
      ? "一致（依据截断片段，完整结构未验证）"
      : "一致（字段结构逐项比对，0 处差异）";
  }
  if (structure.verdict === "different") {
    return `不一致（${structure.differences.length} 处差异）`;
  }
  return `证据不足（inconclusive）：片段被截断，无法定位字段差异（首个分叉偏移 ${structure.divergenceOffset ?? 0} 字节）`;
}

/** 「缓存结构」维度文案。 */
function cacheStatusText(comparison: EvidenceComparison): string {
  if (!comparison.fingerprintComparable) {
    return "未比对（无数据）：账本里没有请求体指纹";
  }
  if (comparison.fingerprintSame) return "一致（等价缓存命中）";
  const structure = comparison.structure;
  if (structure.compared && structure.verdict === "equivalent") {
    return "指纹不同，但可比结构一致";
  }
  if (structure.compared && structure.verdict === "inconclusive") {
    return "指纹不同，但可比结构无法确认（证据不足）";
  }
  if (!structure.compared) {
    return "指纹不同（结构未比对，无法定位差异位置）";
  }
  return `不一致（${comparison.cacheDifferences.length} 处差异）`;
}

/** 候选 id 小标题（没有可验证记录时不写「最近 0 条」）。 */
function candidateHeader(records: readonly VerifiableRecord[]): string {
  if (records.length === 0) return "可验证的候选 id：暂无";
  return `可验证的候选 id（最近 ${Math.min(records.length, VERIFY_CANDIDATE_LIMIT)} 条）：`;
}

/** 候选 id 列表（最近若干条，最新的在前）。 */
export function renderCandidateLines(
  records: readonly VerifiableRecord[],
  limit: number = VERIFY_CANDIDATE_LIMIT,
): string[] {
  const recent = records.slice(-limit).reverse();
  if (recent.length === 0) {
    return ["（账本里还没有可验证的捕获记录；捕获模式为 hash 时才会有。）"];
  }
  return recent.map(
    (record) =>
      `  · ${record.messageId}（requestHash=${shortHash(record.requestHash)}，` +
      `callSite=${record.callSite ?? "（无）"}，ts=${record.event.ts}）`,
  );
}

/** 一条记录的展示行。 */
function recordLine(record: VerifiableRecord): string {
  return (
    `${record.messageId}（requestHash=${shortHash(record.requestHash)}，` +
    `callSite=${record.callSite ?? "（无）"}，ts=${record.event.ts}）`
  );
}

/** 无参数：列出用法与候选 id。 */
export function renderUsageText(records: readonly VerifiableRecord[]): string {
  const lines = [
    HEADER,
    "用法：/verify <id>（id = 捕获记录的 requestHash 或 messageId）。",
    candidateHeader(records),
    ...renderCandidateLines(records),
    "说明：/verify 只做本地 L1 确定性比对（不回放、不盲评、不写 decisions.jsonl）。",
  ];
  return lines.join("\n");
}

/** 未找到 id：友好提示 + 候选 id。 */
export function renderNotFoundText(
  id: string,
  records: readonly VerifiableRecord[],
  hitEvent?: SpendEvent,
): string {
  const lines = [HEADER];
  if (hitEvent !== undefined) {
    lines.push(
      `id=${id} 命中的是一条 ${hitEvent.kind} 记录（不含请求指纹），无法做 L1 请求比对。`,
    );
  } else {
    lines.push(`未找到 id=${id} 的记录。`);
  }
  lines.push(
    candidateHeader(records),
    ...renderCandidateLines(records),
    "提示：id 用捕获记录的 requestHash 或 messageId。",
  );
  return lines.join("\n");
}

/** id 有歧义：列出命中记录，让用户改用 messageId。 */
export function renderAmbiguousText(id: string, matches: readonly VerifiableRecord[]): string {
  const lines = [
    HEADER,
    `id=${id} 命中 ${matches.length} 条记录，无法确定比对对象。`,
    "命中记录：",
    ...matches.map((record) => `  · ${recordLine(record)}`),
    "提示：请改用 messageId（形如 cap:xxxx）来唯一定位。",
  ];
  return lines.join("\n");
}

/** 有目标记录但没有对照记录：证据不足，不下断言。 */
export function renderInconclusiveText(
  target: VerifiableRecord,
  records: readonly VerifiableRecord[],
  reason: string,
): string {
  const lines = [
    HEADER,
    `目标记录：${recordLine(target)}`,
    "结论：无法判定（证据不足，不下断言）",
    `原因：${reason}`,
    candidateHeader(records),
    ...renderCandidateLines(records),
  ];
  return lines.join("\n");
}

/** 一次实际比对的结果文案。 */
export function renderComparisonText(input: {
  target: VerifiableRecord;
  baseline: VerifiableRecord;
  comparison: EvidenceComparison;
  structureReason?: string;
  fingerprintMatches: number;
  sameFingerprintEarlier: number;
}): string {
  const comparison = input.comparison;
  const structure = comparison.structure;
  const differenceCount = comparison.differences.length;
  const lines = [HEADER];

  lines.push(`目标记录：${recordLine(input.target)}`);
  lines.push(`对照记录：${recordLine(input.baseline)}［同 call site 的前序请求］`);
  if (input.fingerprintMatches > 1) {
    lines.push(`提示：该请求指纹在账本里出现 ${input.fingerprintMatches} 次，本条取最近一条。`);
  }

  lines.push(`结论：${conclusionText(comparison)}`);
  lines.push("逐项结果：");

  lines.push(
    `  · 请求结构（归一化骨架，不含明文）：${structureStatusText(comparison, input.structureReason)}`,
  );
  lines.push(
    `  · 缓存结构（stablePrefixFingerprint ← 账本 requestHash）：${cacheStatusText(comparison)}`,
  );

  if (differenceCount === 0 && structure.divergenceOffset === undefined) {
    lines.push("差异明细：无");
  } else {
    lines.push("差异明细：");
    for (const difference of structure.differences) {
      lines.push(
        `  · ${differenceFieldName(difference.path)}：${difference.kind}` +
          `（前值 ${summarizeValue(difference.expected)}，现值 ${summarizeValue(difference.actual)}）`,
      );
    }
    for (const difference of comparison.cacheDifferences) {
      lines.push(
        `  · ${differenceFieldName(difference.path)}：${difference.kind}` +
          `（前值 ${summarizeValue(difference.expected)}，现值 ${summarizeValue(difference.actual)}）`,
      );
    }
    if (structure.divergenceOffset !== undefined) {
      lines.push(
        `  · 骨架片段：首个分叉偏移 ${structure.divergenceOffset} 字节（片段被截断，无法定位字段差异）`,
      );
    }
  }

  lines.push("证据：");
  for (const line of comparison.evidence) {
    lines.push(`  · ${line}`);
  }

  const redundant = comparison.verdict === "equivalent" && differenceCount === 0;
  if (redundant) {
    lines.push("重复劳动判定：是（与紧邻的前序请求完全一致，第二次可省）");
  } else if (input.sameFingerprintEarlier > 0) {
    lines.push(
      `重复劳动判定：是（同一请求指纹在前面已出现 ${input.sameFingerprintEarlier} 次；与紧邻前序请求的差异见上）`,
    );
  } else {
    lines.push("重复劳动判定：否");
  }
  lines.push("外呼：0 次（纯本地确定性比对，未发起任何 provider 请求）");

  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * 命令主体
 * ------------------------------------------------------------------ */

/**
 * `/verify` 的核心逻辑（纯逻辑 + 读账本；不写任何文件、不发起任何请求）。
 *
 * - 无参数 → 列出候选 id；
 * - id 不存在 → 友好提示（不抛错）；
 * - 有目标但没有对照记录 → 证据不足，不下断言；
 * - 否则 → L1 逐项比对 + 差异字段清单。
 */
export function collectVerifyReport(input: VerifyCommandInput): VerifyCommandReport {
  const events = input.events ?? readLedgerEvents(input);
  const records = collectVerifiableRecords(events);
  const id = parseVerifyId(input.args);

  if (id === undefined) {
    return { text: renderUsageText(records), differences: [], ok: false };
  }

  const lookup = findRecordById(records, id);
  if (lookup.status === "ambiguous") {
    return { text: renderAmbiguousText(id, lookup.matches), differences: [], ok: false };
  }
  if (lookup.status === "not-found") {
    const hitEvent = events.find((event) => event.messageId === id);
    return {
      text: renderNotFoundText(id, records, hitEvent),
      differences: [],
      ok: false,
    };
  }

  const target = lookup.record;
  const targetIndex = records.indexOf(target);
  const baseline = findBaselineRecord(records, target);
  if (baseline === undefined) {
    const reason =
      target.callSite === undefined
        ? "该记录没有归组键（callSite），无法确定对照记录"
        : "没有找到同 call site 的前序记录可作对照";
    return {
      text: renderInconclusiveText(target, records, reason),
      differences: [],
      ok: false,
    };
  }

  const beforeSnippet = structureSnippetOf(baseline);
  const afterSnippet = structureSnippetOf(target);

  const comparison = compareRequestEvidence(
    {
      ...(baseline.requestHash === undefined
        ? {}
        : { requestHash: baseline.requestHash }),
      ...(beforeSnippet.ok ? { snippet: beforeSnippet.snippet.text } : {}),
    },
    {
      ...(target.requestHash === undefined ? {} : { requestHash: target.requestHash }),
      ...(afterSnippet.ok ? { snippet: afterSnippet.snippet.text } : {}),
    },
  );

  const structureReason =
    !beforeSnippet.ok
      ? `对照记录：${beforeSnippet.reason}`
      : !afterSnippet.ok
        ? `目标记录：${afterSnippet.reason}`
        : undefined;

  const sameFingerprintEarlier =
    target.requestHash === undefined
      ? 0
      : records
          .slice(0, Math.max(targetIndex, 0))
          .filter((record) => record.requestHash === target.requestHash).length;

  const text = renderComparisonText({
    target,
    baseline,
    comparison,
    ...(structureReason === undefined ? {} : { structureReason }),
    fingerprintMatches: lookup.fingerprintMatches,
    sameFingerprintEarlier,
  });

  return {
    text,
    verdict: comparison.verdict,
    differences: comparison.differences,
    ok: true,
  };
}

/** 生成 `/verify` 的输出文案。 */
export function renderVerifyReport(input: VerifyCommandInput): string {
  return collectVerifyReport(input).text;
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface VerifyCommandContext {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 斜杠命令参数（`<id>`；空串 = 列出候选 id）。 */
  args?: string;
  /** 当前会话 id（用于优先选同会话的前序对照记录）。 */
  sessionManager?: { getSessionId?: () => string };
  ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}

/** 取当前会话 id；宿主抛错时退化为空串。 */
function sessionIdOf(ctx: VerifyCommandContext): string {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? "";
  } catch {
    return "";
  }
}

/**
 * 执行 `/verify`：读账本 → L1 比对 → 通过 `ctx.ui.notify` 输出文案。
 *
 * 只读本地账本：不发起任何请求、不回放、不写 decisions.jsonl。
 */
export function runVerifyCommand(ctx: VerifyCommandContext): string {
  const report = collectVerifyReport({
    cwd: ctx.cwd,
    env: ctx.env,
    args: ctx.args,
    sessionId: sessionIdOf(ctx),
  });
  try {
    ctx.ui?.notify?.(report.text, report.ok ? "info" : "warning");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }
  return report.text;
}
