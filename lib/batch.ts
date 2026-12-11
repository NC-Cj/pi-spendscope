/**
 * Batch（批处理）候选建议 —— 只对「后台无人等待」的 call site 提 potential 建议。
 *
 * 约定来源：
 * - finding 分类表 `batch-candidate`「满足"无人等待"假设（后台子代理、预取、非交互）
 *   ⚠️ 假设，标 estimate」：docs/04-设计方案.md §3.2
 * - 节省额三档 `estimate`（依赖可检验假设，如 Batch 的"无人等待"）与
 *   `potential`（do-not-quote）：docs/04-设计方案.md §3.3
 * - 金额口径「目录估算」（`cost.totalFromProvider = false`）：docs/02 §6、AGENTS.md
 * - 归组键 call site：lib/callsite.ts（只读依赖）
 * - finding 类型 / potential / do-not-quote 语义：lib/attribution.ts（只读依赖）
 *
 * 硬规则（限流）：
 * 1. **前台交互请求一律不产出 batch finding**（用户正在等结果，不该被催着改流程）；
 * 2. 只有来源可判定为「后台」的 call site 才产出，且**档位固定 `estimate`**；
 * 3. batch 是 **potential 建议**：恒 `potential = true` + `doNotQuote = true`，
 *    **不计入确定节省额**，文案必须明示「无人等待」；
 * 4. 后台 call site 还必须**窗口内出现次数 ≥ 阈值**（默认 3 次）才提建议，避免噪声。
 *
 * 本模块是**纯函数**（无 IO、不联网、不写文件）。
 */
import {
  FINDINGS_COST_BASIS,
  requestCostUsd,
  roundUsd,
  uncachedInputCostUsd,
  type AttributionCost,
  type Confidence,
  type Finding,
} from "./attribution.ts";
import { formatUsdAdaptive } from "./money.ts";

/** Batch 候选的 finding 类型（docs/04 §3.2 分类表）。 */
export const BATCH_FINDING_TYPE = "batch-candidate" as const;

/**
 * 节省档位。
 *
 * Batch 依赖「无人等待」这一**可检验假设**，因此档位**固定**为 `estimate`
 * （docs/04 §3.3 三档：`determined` / `estimate` / `potential`）。
 */
export const BATCH_SAVINGS_TIER = "estimate" as const;

/** Batch 节省档位类型（恒为 `"estimate"`）。 */
export type BatchSavingsTier = typeof BATCH_SAVINGS_TIER;

/**
 * 调用方显式标注的 call site 来源。
 *
 * - `interactive`：前台交互（用户正在等）→ **永不**产出 batch 建议；
 * - `subagent`：子代理（后台无人等待）；
 * - `background`：后台任务 / 批处理 / 预取（后台无人等待）。
 */
export type CallSiteSourceTag = "interactive" | "subagent" | "background";

/** call site 的性质：后台（无人等待） / 前台（交互）。 */
export type CallSiteNature = "background" | "interactive";

/** 来源标记 → 性质。`subagent` 与 `background` 都属于「后台无人等待」。 */
const SOURCE_TAG_NATURE: Record<CallSiteSourceTag, CallSiteNature> = {
  interactive: "interactive",
  subagent: "background",
  background: "background",
};

/**
 * 归组键第一段里的「后台」来源标记。
 *
 * 约定：来源标记必须是归组键的**第一段**（如 `subagent:tool:read_file:ab12cd34`），
 * 这样不会把工具名（如 `tool:batch:...`）误判成后台。
 */
export const BACKGROUND_CALL_SITE_MARKERS: readonly string[] = [
  "subagent",
  "sub-agent",
  "child",
  "background",
  "bg",
  "cron",
  "nightly",
  "overnight",
  "prefetch",
  "scheduled",
  "worker",
  "async",
  "daemon",
];

/** 归组键第一段里的「前台交互」来源标记。 */
export const INTERACTIVE_CALL_SITE_MARKERS: readonly string[] = [
  "interactive",
  "foreground",
  "fg",
  "user",
  "session",
  "chat",
  "repl",
  "cli",
  "main",
];

/** call site 归组键 + 可选的显式来源标记。 */
export interface BatchCallSiteRef {
  /** 归组键（lib/callsite.ts 的 `deriveCallSite` 输出）。 */
  callSite: string;
  /** 调用方显式标注的来源（优先级最高）。 */
  source?: CallSiteSourceTag;
}

/** 来源判定的可解释结论。 */
export interface CallSiteSourceDecision {
  /** 性质：后台（无人等待）/ 前台（交互）。 */
  nature: CallSiteNature;
  /** 判定到的来源标记；`"unknown"` 表示没有任何可判定依据。 */
  sourceTag: CallSiteSourceTag | "unknown";
  /** 判定依据（中文，可直接展示给用户）。 */
  basis: string;
}

/** 窗口内出现多少次才提 batch 建议（限流阈值，默认 3 次）。 */
export const DEFAULT_BATCH_MIN_OCCURRENCES = 3;

/**
 * 批处理可摊薄比例的默认值（估算假设）。
 *
 * 保守取 0.5：假设合并同一 call site 的后台请求后，重复的输入侧成本可摊薄约一半。
 * 这是**可检验的假设**（estimate 档），不是确定节省。
 */
export const DEFAULT_BATCH_SAVING_FACTOR = 0.5;

/** batch 建议的默认假设文案（写入 evidence.assumption）。 */
export const DEFAULT_BATCH_ASSUMPTION =
  "无人等待：该 call site 来自后台（非交互 / 子代理），可在无人等待时合并为一批；" +
  "估算按输入侧成本可摊薄 50% 计，非确定节省。";

/** 一条 batch 候选 finding（= lib/attribution.ts 的 `Finding` + batch 专有字段）。 */
export interface BatchFinding extends Finding {
  /** finding 类型恒为 `"batch-candidate"`。 */
  type: typeof BATCH_FINDING_TYPE;
  /** 节省档位恒为 `"estimate"`（docs/04 §3.3）。 */
  tier: BatchSavingsTier;
  /** 建议文案（**必须**明示「无人等待」与「估算」）。 */
  message: string;
  /** 窗口内该 call site 的请求次数（限流命中说明）。 */
  occurrenceCount: number;
  /** 判定到的来源标记（可解释依据）。 */
  sourceTag: CallSiteSourceTag | "unknown";
  /** 估算的节省额（USD，目录估算口径，do-not-quote）。 */
  estimatedSavingUsd: number;
}

/** 参与 batch 判定的请求（金额一律目录估算口径）。 */
export interface BatchCandidateRequest {
  /** 归组键。 */
  callSite: string;
  /** 调用方显式标注的来源（优先级最高）。 */
  source?: CallSiteSourceTag;
  /** 请求时间（ISO 字符串）。 */
  timestamp: string;
  provider: string;
  model: string;
  /** 本次请求金额（目录估算口径）。 */
  cost?: AttributionCost;
}

/** `detectBatchCandidates` 的可注入选项。 */
export interface BatchDetectionOptions {
  /** 窗口内出现次数阈值（默认 {@link DEFAULT_BATCH_MIN_OCCURRENCES}）。 */
  minOccurrences?: number;
  /** 观测窗口起点（ISO）；早于它的请求不参与统计。 */
  windowStart?: string;
  /** 按 call site 指定来源（当请求本身没带 `source` 时的回退）。 */
  sourceByCallSite?: Readonly<Record<string, CallSiteSourceTag>>;
  /** 摊薄比例（0..1，默认 {@link DEFAULT_BATCH_SAVING_FACTOR}）。 */
  savingFactor?: number;
  /** 覆盖 evidence.assumption 的假设文案。 */
  assumption?: string;
}

/** `summarizeBatchSavings` 的输出。 */
export interface BatchSavingsSummary {
  /** 节省档位：恒为 `"estimate"`。 */
  tier: BatchSavingsTier;
  /** potential 估算额（USD，目录估算口径，**不可引用**）。 */
  potentialSavingsUsd: number;
  /** 确定节省额：恒为 0（batch 建议**不进入**确定节省）。 */
  confirmedSavingsUsd: number;
  /** 是否计入确定节省额：恒为 false。 */
  includedInConfirmedSavings: false;
  /** 是否禁止引用金额：恒为 true（potential 类 do-not-quote）。 */
  doNotQuote: true;
  /** 候选条数。 */
  candidateCount: number;
  /** 涉及的后台 call site 数。 */
  callSiteCount: number;
  /** 币种。 */
  currency: "USD";
  /** 金额口径：恒为「目录估算」。 */
  costBasis: typeof FINDINGS_COST_BASIS;
  /** 汇总文案（明示 estimate 档与「无人等待」假设）。 */
  message: string;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function clampFactor(value: unknown): number {
  const factor = num(value);
  if (factor <= 0) return 0;
  if (factor >= 1) return 1;
  return factor;
}

function tsMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 归组键的第一段（小写、去空白）。 */
function firstSegment(callSite: string): string {
  const trimmed = callSite.trim();
  if (trimmed.length === 0) return "";
  const index = trimmed.indexOf(":");
  return (index === -1 ? trimmed : trimmed.slice(0, index)).trim().toLowerCase();
}

/**
 * 判定 call site 的来源（可解释）。
 *
 * 优先级：
 * 1. **调用方显式传入的 `source`**（`interactive` / `subagent` / `background`）；
 * 2. 归组键**第一段**的来源标记（`subagent:` / `background:` / `cron:` … → 后台；
 *    `interactive:` / `session:` / `user:` … → 前台）；
 * 3. **兜底判定为 `interactive`**（fail-safe）：
 *    判不准来源时一律当作前台交互，**宁可不提建议，也不打扰正在等待的用户**。
 */
export function describeCallSiteSource(
  callSite: string | BatchCallSiteRef,
): CallSiteSourceDecision {
  const ref: BatchCallSiteRef =
    typeof callSite === "string" ? { callSite } : { ...callSite };
  const key = typeof ref.callSite === "string" ? ref.callSite.trim() : "";

  if (ref.source !== undefined) {
    const nature = SOURCE_TAG_NATURE[ref.source];
    return {
      nature,
      sourceTag: ref.source,
      basis: `调用方显式标注来源为 ${ref.source}（${nature === "background" ? "后台无人等待" : "前台交互"}）`,
    };
  }

  const segment = firstSegment(key);
  if (segment.length > 0) {
    if (BACKGROUND_CALL_SITE_MARKERS.includes(segment)) {
      return {
        nature: "background",
        sourceTag: "background",
        basis: `归组键来源标记 "${segment}"（后台无人等待）`,
      };
    }
    if (INTERACTIVE_CALL_SITE_MARKERS.includes(segment)) {
      return {
        nature: "interactive",
        sourceTag: "interactive",
        basis: `归组键来源标记 "${segment}"（前台交互）`,
      };
    }
  }

  return {
    nature: "interactive",
    sourceTag: "unknown",
    basis: "未能判定为后台来源，兜底按前台交互处理（不产出 batch 建议）",
  };
}

/** call site 的来源性质：`"background"`（后台无人等待）/ `"interactive"`（前台交互）。 */
export function classifyCallSiteSource(
  callSite: string | BatchCallSiteRef,
): CallSiteNature {
  return describeCallSiteSource(callSite).nature;
}

/** call site 是否为「后台无人等待」。 */
export function isBackgroundCallSite(callSite: string | BatchCallSiteRef): boolean {
  return describeCallSiteSource(callSite).nature === "background";
}

/** call site 是否为「前台交互」（永不产出 batch 建议）。 */
export function isInteractiveCallSite(callSite: string | BatchCallSiteRef): boolean {
  return describeCallSiteSource(callSite).nature === "interactive";
}

/** 同一 call site 内部的请求集合。 */
interface BatchGroup {
  callSite: string;
  requests: BatchCandidateRequest[];
  /** 请求里显式带过的来源标记（去重）。 */
  explicitSources: Set<CallSiteSourceTag>;
}

/** 一个 call site 的来源判定（优先请求内的显式来源，其次 options 映射，最后归组键标记）。 */
function decideGroupSource(
  group: BatchGroup,
  sourceByCallSite: Readonly<Record<string, CallSiteSourceTag>> | undefined,
): CallSiteSourceDecision {
  if (group.explicitSources.size > 1) {
    // 同一 call site 出现互相矛盾的来源标记 → 无法确认「无人等待」→ 兜底前台。
    return {
      nature: "interactive",
      sourceTag: "unknown",
      basis: "同一 call site 出现多个互相矛盾的来源标记，无法确认无人等待（按前台处理）",
    };
  }
  const explicit = [...group.explicitSources][0];
  if (explicit !== undefined) {
    return describeCallSiteSource({ callSite: group.callSite, source: explicit });
  }
  const mapped = sourceByCallSite?.[group.callSite];
  if (mapped !== undefined) {
    return describeCallSiteSource({ callSite: group.callSite, source: mapped });
  }
  return describeCallSiteSource(group.callSite);
}

/**
 * USD 文案格式化（自适应精度：小额不再被舍成 $0.00）。
 *
 * 【为什么】原先固定 6 位小数（与 roundUsd 精度一致），但两位/六位混用会让
 * 常规金额变成 `$0.421200`，可读性差且与命令层口径不一致；
 * 统一走 `lib/money.ts` 的自适应精度。
 */
function formatUsd(amount: number): string {
  return formatUsdAdaptive(amount);
}

/** 产出一条 batch 候选 finding。 */
function makeBatchFinding(
  group: BatchGroup,
  decision: CallSiteSourceDecision,
  options: BatchDetectionOptions,
): BatchFinding {
  const savingFactor = clampFactor(
    options.savingFactor === undefined ? DEFAULT_BATCH_SAVING_FACTOR : options.savingFactor,
  );
  const assumption = options.assumption ?? DEFAULT_BATCH_ASSUMPTION;

  let affectedUsd = 0;
  let totalUsd = 0;
  for (const request of group.requests) {
    affectedUsd += uncachedInputCostUsd(request.cost);
    totalUsd += requestCostUsd(request.cost);
  }
  affectedUsd = roundUsd(affectedUsd);
  totalUsd = roundUsd(totalUsd);

  // 估算额：以「受影响金额」与「请求总额」中较小者为基数（不外推）。
  const base = Math.min(affectedUsd, totalUsd);
  const estimatedSavingUsd = roundUsd(base * savingFactor);

  const first = group.requests[0];
  const timestamp = group.requests[group.requests.length - 1].timestamp;
  const message =
    `该后台 call site 在窗口内出现 ${group.requests.length} 次` +
    `（来源：${decision.basis}）；可在无人等待时批量合并，` +
    `节省约 ${formatUsd(estimatedSavingUsd)}（估算；目录估算口径，不计入确定节省额）`;

  const confidence: Confidence = "low";
  const finding: BatchFinding = {
    id: `${BATCH_FINDING_TYPE}#${group.callSite}#${timestamp}`,
    type: BATCH_FINDING_TYPE,
    callSite: group.callSite,
    timestamp,
    costImpactUsd: affectedUsd,
    potential: true,
    // potential 类恒 do-not-quote（docs/04 §3.3）。
    doNotQuote: true,
    savingFactor,
    confidence,
    costBasis: FINDINGS_COST_BASIS,
    evidence: {
      kind: BATCH_FINDING_TYPE,
      strategy: "batch",
      assumption,
      provider: first.provider,
      model: first.model,
      requestCostUsd: totalUsd,
    },
    tier: BATCH_SAVINGS_TIER,
    message,
    occurrenceCount: group.requests.length,
    sourceTag: decision.sourceTag,
    estimatedSavingUsd,
  };
  return finding;
}

/**
 * 主入口：对请求序列产出 batch 候选建议（纯函数、确定性）。
 *
 * 流程：
 * 1. 按 `windowStart` 过滤窗口外的请求；
 * 2. 按 call site 归组（lib/callsite.ts 的归组键语义）；
 * 3. **限流**：窗口内出现次数 < `minOccurrences`（默认 3）→ 不产出；
 * 4. **限流**：来源判定为「前台交互」→ **一律不产出**；
 * 5. 后台 call site → 产出一条 `batch-candidate` finding：
 *    `potential = true`、`doNotQuote = true`、`tier = "estimate"`、文案明示「无人等待」。
 *
 * 输出顺序：按 call site 首次出现顺序（与输入顺序一致）。
 */
export function detectBatchCandidates(
  requests: readonly BatchCandidateRequest[],
  options: BatchDetectionOptions = {},
): BatchFinding[] {
  const minOccurrences = Math.max(
    1,
    Math.trunc(options.minOccurrences ?? DEFAULT_BATCH_MIN_OCCURRENCES),
  );
  const windowStartMs =
    options.windowStart === undefined ? undefined : tsMs(options.windowStart);

  const groups = new Map<string, BatchGroup>();
  for (const request of requests) {
    if (typeof request.callSite !== "string" || request.callSite.length === 0) continue;
    if (windowStartMs !== undefined && tsMs(request.timestamp) < windowStartMs) continue;
    let group = groups.get(request.callSite);
    if (group === undefined) {
      group = { callSite: request.callSite, requests: [], explicitSources: new Set() };
      groups.set(request.callSite, group);
    }
    group.requests.push(request);
    if (request.source !== undefined) group.explicitSources.add(request.source);
  }

  const findings: BatchFinding[] = [];
  for (const group of groups.values()) {
    // 限流 ①：窗口内出现次数不足 → 不提（避免噪声）。
    if (group.requests.length < minOccurrences) continue;
    // 限流 ②：前台交互 → 一律不产出。
    const decision = decideGroupSource(group, options.sourceByCallSite);
    if (decision.nature !== "background") continue;
    findings.push(makeBatchFinding(group, decision, options));
  }
  return findings;
}

/**
 * 汇总 batch 候选的估算节省额。
 *
 * - 只汇总 **potential**（`potential = true` 且 `doNotQuote = true`）候选的估算额；
 * - 档位恒为 `estimate`，**不进入确定节省额**（`confirmedSavingsUsd` 恒为 0）；
 * - 金额口径：目录估算（`cost.totalFromProvider = false`）。
 */
export function summarizeBatchSavings(
  candidates: readonly BatchFinding[],
): BatchSavingsSummary {
  const quoteable = candidates.filter(
    (candidate) => candidate.potential === true && candidate.doNotQuote === true,
  );
  let total = 0;
  const callSites = new Set<string>();
  for (const candidate of quoteable) {
    total += candidate.estimatedSavingUsd;
    callSites.add(candidate.callSite);
  }
  const potentialSavingsUsd = roundUsd(total);

  return {
    tier: BATCH_SAVINGS_TIER,
    potentialSavingsUsd,
    confirmedSavingsUsd: 0,
    includedInConfirmedSavings: false,
    doNotQuote: true,
    candidateCount: quoteable.length,
    callSiteCount: callSites.size,
    currency: "USD",
    costBasis: FINDINGS_COST_BASIS,
    message:
      `批处理估算节省约 ${formatUsd(potentialSavingsUsd)}` +
      `（estimate 档；基于「无人等待」假设，目录估算口径，不计入确定节省额）`,
  };
}
