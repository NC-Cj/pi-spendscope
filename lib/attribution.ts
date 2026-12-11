/**
 * 归因 findings —— 把「请求序列 + 账本金额」变成可解释的浪费归因（纯函数，无 IO）。
 *
 * 约定来源：
 * - finding 分类表（prefix-drift / cold-start / model-switch / idle-over-ttl /
 *   cache-not-enabled，以及 potential 档）：docs/04-设计方案.md §3.2
 * - 节省额三档与「同一 call site 的多项节省按乘性复合，不相加」：docs/04 §3.3
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6、AGENTS.md
 * - 公共前缀 / 分叉偏移 / 易变内容分类：lib/prefix.ts（只读依赖）
 * - 归组键 call site：lib/callsite.ts（只读依赖）
 *
 * 本模块**不做任何 IO，也不探测网络**：
 * - 缓存是否启用、provider 是否支持缓存、请求体字节数、TTL 档位等全部由调用方注入；
 * - 金额一律「目录估算」口径（`costBasis = "catalog-estimate"`）；
 * - 这里只产出「受影响金额」与「乘性复合后的确定节省上限」，
 *   单价与各 provider 的倍率公式由 lib/savings.ts（T-009）落地。
 */
import type { VolatileReason } from "./prefix.ts";

/** finding 类型（docs/04 §3.2）。前五类是「确定」类，最后一类是 potential 类。 */
export type FindingType =
  | "prefix-drift"
  | "cold-start"
  | "model-switch"
  | "idle-over-ttl"
  | "cache-disabled"
  | "batch-candidate";

/** 全部 finding 类型（顺序即展示顺序的默认建议）。 */
export const FINDING_TYPES: readonly FindingType[] = [
  "prefix-drift",
  "cold-start",
  "model-switch",
  "idle-over-ttl",
  "cache-disabled",
  "batch-candidate",
];

/** 置信档（docs/04 §4「置信档」）。 */
export type Confidence = "high" | "medium" | "low";

/** 金额口径标记：始终是目录估算（供应商真实账单口径本插件不读）。 */
export const FINDINGS_COST_BASIS = "catalog-estimate" as const;

/** 缓存 TTL 档位：Anthropic 5m / 1h 语义分开，OpenAI 30m / 12h。 */
export type CacheTtlTier = "5m" | "1h" | "30m" | "12h";

/** 各档位对应的分钟数（便于文案展示）。 */
export const CACHE_TTL_MINUTES: Record<CacheTtlTier, number> = {
  "5m": 5,
  "1h": 60,
  "30m": 30,
  "12h": 720,
};

/**
 * 缓存 TTL 常量表（provider → 档位 → 毫秒）。
 *
 * 可注入（便于测试与后续按 provider 细分）；缺省用 {@link DEFAULT_CACHE_TTL_TABLE}。
 * 表里没有的 provider / 档位 → **不产出 idle-over-ttl**（不臆造 TTL）。
 */
export interface CacheTtlTable {
  [provider: string]: Partial<Record<CacheTtlTier, number>>;
}

/**
 * 默认 TTL 表。
 *
 * - Anthropic：5m = 5 分钟，1h = 1 小时（两档语义分开，必须按请求声明的档位判定）；
 * - OpenAI：30m = 30 分钟，12h = 12 小时（缓存写入为附加费语义，见 docs/04 §3.3）。
 */
export const DEFAULT_CACHE_TTL_TABLE: CacheTtlTable = {
  anthropic: { "5m": 5 * 60_000, "1h": 60 * 60_000 },
  openai: { "30m": 30 * 60_000, "12h": 12 * 60 * 60_000 },
};

/** provider 未声明档位时的默认档位。 */
const PROVIDER_DEFAULT_TIER: Record<string, CacheTtlTier> = {
  anthropic: "5m",
  openai: "30m",
};

/** 请求金额（目录估算口径；字段宽松，兼容 lib/ledger.ts 的 SpendCost）。 */
export interface AttributionCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  /** false = 目录估算；true = 供应商账单（本插件只接受 false 口径）。 */
  totalFromProvider?: boolean;
}

/**
 * 一次请求的归因输入。
 *
 * 「请求序列」的元素形态：调用方把 ledger 的 usage 事件与捕获层的分析结果
 * （lib/prefix.ts 的 `analyzePrefix` 输出）合并到这里。
 */
export interface AttributionRequest {
  /** 归组键（来自 lib/callsite.ts 的 `deriveCallSite`）。 */
  callSite: string;
  /** 请求时间（ISO 字符串）。 */
  timestamp: string;
  provider: string;
  model: string;
  /** 与**同 call site 上一请求**的最长公共前缀字节数（lib/prefix.ts 的 analyzePrefix 结果）。 */
  prefixBytes?: number;
  /** 分叉字节偏移（= prefixBytes；无同 call site 历史时为 undefined）。 */
  divergenceOffset?: number;
  /** 分叉点附近是否易变内容（lib/prefix.ts 的 analyzePrefix 结果）。 */
  volatile?: boolean;
  /** 易变内容类型（timestamp / uuid / absolute-path / autoincrement / unknown）。 */
  divergenceReason?: VolatileReason;
  /**
   * 「本可缓存的稳定前缀」长度（字节）。
   *
   * 漂移判定（见 {@link detectPrefixDrift}）：稳定前缀**相对上一请求明显缩短**、
   * 或请求被**改写**（而非追加）→ prefix-drift。
   * 缺省时用 `requestBytes`（整个请求体都当作可缓存前缀）。
   */
  stablePrefixBytes?: number;
  /** 请求体字节数。 */
  requestBytes?: number;
  /**
   * 上一请求体字节数（与 `prefixBytes` 同一口径）。
   *
   * 用于判定「公共前缀是否覆盖了上一请求的全部字节」：
   * 覆盖了 → 本次请求只是**追加**，不是漂移。
   */
  previousRequestBytes?: number;
  /**
   * 上一请求的稳定前缀长度（字节）。
   *
   * 用于判定「稳定前缀是否**相对下降**」（真机上唯一值得报的漂移形态）。
   */
  previousStablePrefixBytes?: number;
  /**
   * 本次请求是否为「上一请求 + 追加内容」（累积式请求）。
   *
   * - `true`：调用方已确认是追加（真机 Pi 每轮都这样）→ **不判 prefix-drift**；
   * - `false`：调用方已确认是**改写**（请求被重写而非追加）→ 判 prefix-drift；
   * - `undefined`：调用方没有这个信息 → 回退到旧判定（分叉点命中易变内容）。
   */
  appendOnly?: boolean;
  /** 缓存是否启用（**由调用方传入**，插件不自行探测）。 */
  cacheEnabled?: boolean;
  /** provider 是否支持缓存（由调用方传入）。 */
  cacheSupported?: boolean;
  /** 请求声明的缓存 TTL 档位（Anthropic 5m/1h、OpenAI 30m/12h）。 */
  cacheTtlTier?: CacheTtlTier;
  /** 本次请求的金额（目录估算口径）。 */
  cost?: AttributionCost;
  /** 节省比例因子（0..1）：修掉这条 finding 能省下「受影响金额」的多少。缺省 1。 */
  savingFactor?: number;
  /**
   * 可选的批处理 / 合并请求机会标记。
   *
   * 产出 potential 类 finding：`potential = true` 且 `doNotQuote = true`，
   * 不计入确定节省额（docs/04 §3.3 的 potential 档）。
   */
  potential?: { strategy: "batch" | "merge"; assumption: string };
}

/**
 * prefix-drift 的子类型（决定证据怎么讲、怎么渲染）。
 *
 * - `shortened`：稳定前缀相对上一请求**明显缩短**（真实缓存失效，最该报）；
 * - `rewrite`：请求被**改写**而非追加（分叉点不在末尾）；
 * - `volatile`：旧口径（分叉点命中易变内容且公共前缀短于稳定前缀），
 *   保留它是为了兼容没有「追加 vs 改写」信息的调用方（含账本路径）。
 */
export type PrefixDriftKind = "shortened" | "rewrite" | "volatile";

/** 前缀漂移证据。 */
export interface PrefixDriftEvidence {
  kind: "prefix-drift";
  /** 公共前缀字节数（与上一请求）。 */
  prefixBytes: number;
  /** 本可缓存的稳定前缀长度。 */
  stablePrefixBytes: number;
  /** 分叉字节偏移。 */
  divergenceOffset: number;
  /** 分叉点附近的易变内容类型。 */
  volatileReason: VolatileReason;
  provider: string;
  model: string;
  /** 本次请求的总金额（目录估算口径）。 */
  requestCostUsd: number;
  /** 漂移子类型（缺省按旧口径 `volatile` 解读）。 */
  driftKind?: PrefixDriftKind;
  /** 稳定前缀下降的字节数（`driftKind = "shortened"` 时有值）。 */
  stablePrefixDropBytes?: number;
  /** 稳定前缀下降的比例（0..1，`driftKind = "shortened"` 时有值）。 */
  stablePrefixDropRatio?: number;
  /** 上一请求的稳定前缀长度（字节，`driftKind = "shortened"` 时用于对比）。 */
  previousStablePrefixBytes?: number;
  /** 分叉点是否落在上一请求末尾（true = 纯追加；调用方给了尺寸信息时才有值）。 */
  divergenceAtEnd?: boolean;
}

/** 冷启动证据。 */
export interface ColdStartEvidence {
  kind: "cold-start";
  /** 窗口内该 call site 的历史请求数（冷启动时为 0）。 */
  priorRequestCount: number;
  provider: string;
  model: string;
  requestCostUsd: number;
}

/** 模型切换证据。 */
export interface ModelSwitchEvidence {
  kind: "model-switch";
  fromModel: string;
  toModel: string;
  fromProvider: string;
  toProvider: string;
  provider: string;
  model: string;
  requestCostUsd: number;
}

/** 空闲超过 TTL 证据。 */
export interface IdleOverTtlEvidence {
  kind: "idle-over-ttl";
  /** 距同 call site 上一次请求的空闲时长（毫秒）。 */
  idleMs: number;
  /** 判定用的 TTL（毫秒）。 */
  ttlMs: number;
  /** 判定用的 TTL 档位。 */
  ttlTier: CacheTtlTier;
  provider: string;
  model: string;
  requestCostUsd: number;
}

/** 缓存未启用证据。 */
export interface CacheDisabledEvidence {
  kind: "cache-disabled";
  provider: string;
  model: string;
  /** provider 是否支持缓存（此处恒为 true）。 */
  cacheSupported: true;
  requestCostUsd: number;
}

/** potential（批处理 / 合并）证据。 */
export interface BatchCandidateEvidence {
  kind: "batch-candidate";
  /** 机会类型：批处理 / 合并请求。 */
  strategy: "batch" | "merge";
  /** 成立所依赖的假设（potential 类不可直接引用金额的原因）。 */
  assumption: string;
  provider: string;
  model: string;
  requestCostUsd: number;
}

/** 结构化证据（按 finding 类型区分）。 */
export type FindingEvidence =
  | PrefixDriftEvidence
  | ColdStartEvidence
  | ModelSwitchEvidence
  | IdleOverTtlEvidence
  | CacheDisabledEvidence
  | BatchCandidateEvidence;

/** 一条归因 finding。 */
export interface Finding {
  /** 稳定 id（`类型#callSite#时间`），便于 `/waste --explain <id>` 引用。 */
  id: string;
  type: FindingType;
  /** 归组键。 */
  callSite: string;
  /** 分叉字节偏移；只有 prefix-drift 有值，其余类型为 undefined。 */
  byteOffset?: number;
  /** 请求时间（ISO 字符串）。 */
  timestamp: string;
  /**
   * 金额影响（USD，目录估算口径）。
   *
   * 口径：**本次请求「未命中缓存的输入侧成本」= cost.input + cost.cacheWrite**
   * （命中缓存时这部分本应按 cacheRead 计价）。
   */
  costImpactUsd: number;
  /** 是否 potential 类（依赖假设，不可直接引用金额）。 */
  potential: boolean;
  /** 是否禁止引用金额；potential 类恒为 true。 */
  doNotQuote: boolean;
  /** 节省比例因子（0..1），参与乘性复合。 */
  savingFactor: number;
  /** 置信档。 */
  confidence: Confidence;
  /** 金额口径标记（恒为「目录估算」）。 */
  costBasis: typeof FINDINGS_COST_BASIS;
  /** 结构化证据。 */
  evidence: FindingEvidence;
}

/** analyzeFindings 的输入。 */
export interface FindingsInput {
  /** 请求序列（任意顺序；内部按时间升序稳定排序）。 */
  requests: readonly AttributionRequest[];
  /** 缓存 TTL 常量表（可注入）；缺省用 {@link DEFAULT_CACHE_TTL_TABLE}。 */
  ttlTable?: CacheTtlTable;
  /** 观测窗口起点（ISO）；早于它的请求不参与分析。 */
  windowStart?: string;
  /** 窗口开始前已出现过的 call site（用于避免把老 call site 误判为冷启动）。 */
  priorCallSites?: readonly string[];
}

/** summarizeFindings 的输出。 */
export interface FindingsSummary {
  /** 确定节省额（USD，目录估算口径）：只由 `potential = false` 的 finding 复合得出。 */
  confirmedSavingsUsd: number;
  /** potential 节省额（USD，目录估算口径）：**不可引用**（do-not-quote）。 */
  potentialSavingsUsd: number;
  /** 确定类 finding 条数。 */
  confirmedCount: number;
  /** potential 类 finding 条数。 */
  potentialCount: number;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 金额取整到 6 位小数（消除浮点噪声，USD 口径）。 */
export function roundUsd(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 1e6) / 1e6;
}

function clampFactor(value: unknown): number {
  const factor = num(value);
  if (factor <= 0) return 0;
  if (factor >= 1) return 1;
  return factor;
}

/** 请求总金额（目录估算口径）；`total` 缺省时由四项之和推导。 */
export function requestCostUsd(cost: AttributionCost | undefined): number {
  if (cost === undefined) return 0;
  const total = num(cost.total);
  if (total !== 0) return roundUsd(total);
  return roundUsd(
    num(cost.input) + num(cost.output) + num(cost.cacheRead) + num(cost.cacheWrite),
  );
}

/**
 * 「未命中缓存的输入侧成本」= `cost.input + cost.cacheWrite`。
 *
 * 这是本模块统一的**金额影响口径**：命中缓存时这部分本应按 cacheRead 计价。
 */
export function uncachedInputCostUsd(cost: AttributionCost | undefined): number {
  if (cost === undefined) return 0;
  return roundUsd(num(cost.input) + num(cost.cacheWrite));
}

function tsMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** provider 名归一化（小写）。 */
function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

/**
 * 解析某次请求适用的缓存 TTL。
 *
 * 规则：
 * 1. 请求声明了档位 → 用该档位；表里没有该档位 → **返回 null**（不臆造 TTL）；
 * 2. 请求没声明档位 → 用 provider 的默认档位（anthropic 5m / openai 30m）；
 * 3. provider 不在表里 → 返回 null。
 */
export function resolveCacheTtl(
  provider: string,
  tier: CacheTtlTier | undefined,
  table: CacheTtlTable = DEFAULT_CACHE_TTL_TABLE,
): { tier: CacheTtlTier; ttlMs: number } | null {
  const rules = table[normalizeProvider(provider)];
  if (rules === undefined) return null;
  if (tier !== undefined) {
    const ttlMs = rules[tier];
    return ttlMs === undefined ? null : { tier, ttlMs };
  }
  const fallback = PROVIDER_DEFAULT_TIER[normalizeProvider(provider)];
  if (fallback !== undefined && rules[fallback] !== undefined) {
    return { tier: fallback, ttlMs: rules[fallback] as number };
  }
  const entries = Object.entries(rules);
  if (entries.length === 1) {
    return { tier: entries[0][0] as CacheTtlTier, ttlMs: entries[0][1] as number };
  }
  return null;
}

/** 缓存是否适用（provider 支持缓存且本次请求声明启用）。 */
function cachingApplicable(request: AttributionRequest): boolean {
  return request.cacheSupported !== false && request.cacheEnabled !== false;
}

function makeFinding(input: {
  type: FindingType;
  callSite: string;
  byteOffset?: number;
  timestamp: string;
  costImpactUsd: number;
  potential?: boolean;
  savingFactor?: number;
  confidence: Confidence;
  evidence: FindingEvidence;
}): Finding {
  const potential = input.potential === true;
  return {
    id: `${input.type}#${input.callSite}#${input.timestamp}`,
    type: input.type,
    callSite: input.callSite,
    byteOffset: input.byteOffset,
    timestamp: input.timestamp,
    costImpactUsd: roundUsd(input.costImpactUsd),
    potential,
    // potential 类一律禁止引用金额（docs/04 §3.3）。
    doNotQuote: potential,
    savingFactor: clampFactor(input.savingFactor ?? 1),
    confidence: input.confidence,
    costBasis: FINDINGS_COST_BASIS,
    evidence: input.evidence,
  };
}

/**
 * 稳定前缀「明显缩短」的判定阈值（字节）。
 *
 * 为什么要有阈值：真实请求体是累积式的（后一次 = 前一次 + 新增内容），
 * 分叉点必然落在末尾 → 旧判定「公共前缀 < 稳定前缀」恒成立，
 * 实测每次都报漂移，证据形如「公共前缀 50558 字节 < 稳定前缀 50559 字节」，
 * 只差 1 字节，纯噪声。所以只有「稳定前缀**相对上一请求明显缩短**」才算真漂移。
 */
export const MIN_STABLE_PREFIX_DROP_BYTES = 256;

/**
 * 稳定前缀「明显缩短」的比例阈值（0..1）。
 *
 * 与 {@link MIN_STABLE_PREFIX_DROP_BYTES} 是「或」的关系：
 * 字节数够大、或比例够大，任一满足即判为真漂移。
 */
export const MIN_STABLE_PREFIX_DROP_RATIO = 0.2;

/** 比例取整（保留 4 位小数，避免浮点噪声进证据）。 */
function roundRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

/** 构造一条 prefix-drift finding（各子类型共用）。 */
function makePrefixDriftFinding(
  curr: AttributionRequest,
  detail: {
    prefixBytes: number;
    stablePrefixBytes: number;
    driftKind: PrefixDriftKind;
    volatileReason: VolatileReason;
    stablePrefixDropBytes?: number;
    stablePrefixDropRatio?: number;
    previousStablePrefixBytes?: number;
    divergenceAtEnd?: boolean;
  },
): Finding {
  return makeFinding({
    type: "prefix-drift",
    callSite: curr.callSite,
    byteOffset: detail.prefixBytes,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    savingFactor: curr.savingFactor,
    // 只有旧口径（易变内容）才可能是「认不准」的 medium；结构性证据一律 high。
    confidence: detail.driftKind === "volatile" && detail.volatileReason === "unknown"
      ? "medium"
      : "high",
    evidence: {
      kind: "prefix-drift",
      prefixBytes: detail.prefixBytes,
      stablePrefixBytes: detail.stablePrefixBytes,
      divergenceOffset: detail.prefixBytes,
      volatileReason: detail.volatileReason,
      provider: curr.provider,
      model: curr.model,
      requestCostUsd: requestCostUsd(curr.cost),
      driftKind: detail.driftKind,
      stablePrefixDropBytes: detail.stablePrefixDropBytes,
      stablePrefixDropRatio: detail.stablePrefixDropRatio,
      previousStablePrefixBytes: detail.previousStablePrefixBytes,
      divergenceAtEnd: detail.divergenceAtEnd,
    },
  });
}

/**
 * prefix-drift：同 call site 相邻两请求之间，**可缓存前缀被破坏**。
 *
 * 【为什么改判定规则（T-027，真机 P1）】
 * 旧规则：公共前缀字节数 < 稳定前缀长度，且分叉点被判为易变内容 → 报漂移。
 * 真机上这条规则**恒成立**：Pi 的 provider 请求体是累积式的
 * （后一次 = 前一次 + 新增内容），分叉点必然落在末尾，于是每次请求都报一次
 * 「公共前缀 50558 字节 < 稳定前缀 50559 字节」——只差 1 字节的纯噪声，
 * 把真正的漂淹没了。
 *
 * 【新规则（按顺序）】
 * 1. **稳定前缀相对上一请求明显缩短**（下降 ≥ {@link MIN_STABLE_PREFIX_DROP_BYTES} 字节
 *    或 ≥ {@link MIN_STABLE_PREFIX_DROP_RATIO} 比例）→ 报 `shortened`，
 *    证据带上下降字节数与比例。这是真机上唯一值得报的漂移形态（缓存前缀真的没了）。
 * 2. 调用方标记 `appendOnly = true`（确认是累积式追加）→ **不报**。
 * 3. 调用方标记 `appendOnly = false`（确认是改写而非追加）→ 报 `rewrite`。
 * 4. 公共前缀覆盖了上一请求的**全部**字节 → 说明只是追加 → **不报**。
 * 5. 其余情况（调用方没有「追加 vs 改写」信息，含账本路径）→ 回退旧规则，
 *    报 `volatile`（保证既有调用方与既有测试的行为不变）。
 *
 * 判定所需的前缀分析结果由调用方从 lib/prefix.ts 的 `analyzePrefix` 传入；
 * 本模块不重新计算明文字节。
 */
export function detectPrefixDrift(
  prev: AttributionRequest,
  curr: AttributionRequest,
): Finding | null {
  if (prev.callSite !== curr.callSite) return null;
  const prefixBytes = curr.prefixBytes ?? curr.divergenceOffset;
  if (prefixBytes === undefined) return null;

  const prevStable = curr.previousStablePrefixBytes ?? prev.stablePrefixBytes ?? prev.requestBytes;
  const currStable = curr.stablePrefixBytes ?? curr.requestBytes;
  const prevBytes = curr.previousRequestBytes ?? prev.requestBytes;
  const reason: VolatileReason = curr.divergenceReason ?? "unknown";

  // ① 稳定前缀相对上一请求明显缩短 → 真漂移（报）。
  if (prevStable !== undefined && currStable !== undefined && prevStable > currStable) {
    const dropBytes = prevStable - currStable;
    const dropRatio = prevStable > 0 ? dropBytes / prevStable : 0;
    if (dropBytes >= MIN_STABLE_PREFIX_DROP_BYTES || dropRatio >= MIN_STABLE_PREFIX_DROP_RATIO) {
      return makePrefixDriftFinding(curr, {
        prefixBytes,
        stablePrefixBytes: currStable,
        driftKind: "shortened",
        volatileReason: reason,
        stablePrefixDropBytes: dropBytes,
        stablePrefixDropRatio: roundRatio(dropRatio),
        previousStablePrefixBytes: prevStable,
        divergenceAtEnd: prevBytes === undefined ? undefined : prefixBytes >= prevBytes,
      });
    }
  }

  // ② 累积式追加（调用方确认）→ 不是漂移，不报（真机 P1 噪声的主来源）。
  if (curr.appendOnly === true) return null;

  // ③ 调用方确认是改写（分叉点不在末尾）→ 报。
  if (curr.appendOnly === false) {
    return makePrefixDriftFinding(curr, {
      prefixBytes,
      stablePrefixBytes: currStable ?? prefixBytes,
      driftKind: "rewrite",
      volatileReason: reason,
      previousStablePrefixBytes: prevStable,
      divergenceAtEnd: false,
    });
  }

  // ④ 公共前缀覆盖了上一请求的全部字节 → 纯追加 → 不报。
  if (prevBytes !== undefined && prefixBytes >= prevBytes) return null;

  // ⑤ 回退旧规则（分叉点命中易变内容）：保证没有「追加 vs 改写」信息的调用方行为不变。
  if (curr.volatile !== true) return null;
  if (currStable !== undefined && prefixBytes >= currStable) return null;
  return makePrefixDriftFinding(curr, {
    prefixBytes,
    stablePrefixBytes: currStable ?? prefixBytes,
    driftKind: "volatile",
    volatileReason: reason,
    previousStablePrefixBytes: prevStable,
  });
}

/**
 * cold-start：该 call site 在窗口内首次出现（无同 call site 历史请求）。
 *
 * `priorRequestCount` 为窗口内已见到的同 call site 请求数（0 才是冷启动）。
 */
export function detectColdStart(
  curr: AttributionRequest,
  priorRequestCount: number,
): Finding | null {
  if (priorRequestCount > 0) return null;
  return makeFinding({
    type: "cold-start",
    callSite: curr.callSite,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    savingFactor: curr.savingFactor,
    confidence: "high",
    evidence: {
      kind: "cold-start",
      priorRequestCount,
      provider: curr.provider,
      model: curr.model,
      requestCostUsd: requestCostUsd(curr.cost),
    },
  });
}

/**
 * model-switch：同 call site 前后模型不同 → 缓存不跨模型（docs/04 §3.2）。
 *
 * provider 也变了（等价于换缓存域）时同样归到这一类，证据里带前后 provider。
 */
export function detectModelSwitch(
  prev: AttributionRequest,
  curr: AttributionRequest,
): Finding | null {
  if (prev.callSite !== curr.callSite) return null;
  const sameModel = prev.model === curr.model;
  const sameProvider = prev.provider === curr.provider;
  if (sameModel && sameProvider) return null;
  return makeFinding({
    type: "model-switch",
    callSite: curr.callSite,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    savingFactor: curr.savingFactor,
    confidence: "high",
    evidence: {
      kind: "model-switch",
      fromModel: prev.model,
      toModel: curr.model,
      fromProvider: prev.provider,
      toProvider: curr.provider,
      provider: curr.provider,
      model: curr.model,
      requestCostUsd: requestCostUsd(curr.cost),
    },
  });
}

/**
 * idle-over-ttl：距上次同 call site 请求超过缓存 TTL（docs/04 §3.2）。
 *
 * TTL 按 provider / 档位查表（可注入）；判定为**严格大于** TTL 才算过期。
 * 请求没声明档位时用 provider 默认档位（anthropic 5m / openai 30m）。
 */
export function detectIdleOverTtl(
  prev: AttributionRequest,
  curr: AttributionRequest,
  table: CacheTtlTable = DEFAULT_CACHE_TTL_TABLE,
): Finding | null {
  if (prev.callSite !== curr.callSite) return null;
  if (!cachingApplicable(curr)) return null;
  const tier = curr.cacheTtlTier ?? prev.cacheTtlTier;
  const ttl = resolveCacheTtl(curr.provider, tier, table);
  if (ttl === null) return null;
  const idleMs = tsMs(curr.timestamp) - tsMs(prev.timestamp);
  if (idleMs <= ttl.ttlMs) return null;
  return makeFinding({
    type: "idle-over-ttl",
    callSite: curr.callSite,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    savingFactor: curr.savingFactor,
    confidence: "high",
    evidence: {
      kind: "idle-over-ttl",
      idleMs,
      ttlMs: ttl.ttlMs,
      ttlTier: ttl.tier,
      provider: curr.provider,
      model: curr.model,
      requestCostUsd: requestCostUsd(curr.cost),
    },
  });
}

/**
 * cache-disabled：provider 支持缓存，但请求上下文里明确没有启用缓存。
 *
 * 「是否启用」由调用方注入（插件不自行探测网络）；两边都明确时才判 finding。
 */
export function detectCacheDisabled(curr: AttributionRequest): Finding | null {
  if (curr.cacheSupported !== true) return null;
  if (curr.cacheEnabled !== false) return null;
  return makeFinding({
    type: "cache-disabled",
    callSite: curr.callSite,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    savingFactor: curr.savingFactor,
    confidence: "high",
    evidence: {
      kind: "cache-disabled",
      provider: curr.provider,
      model: curr.model,
      cacheSupported: true,
      requestCostUsd: requestCostUsd(curr.cost),
    },
  });
}

/**
 * potential 机会（批处理 / 合并请求）→ 产出 `batch-candidate` finding。
 *
 * 这类是**假设**（如「无人等待」），因此固定 `potential = true` 且 `doNotQuote = true`，
 * 永远不计入确定节省额（docs/04 §3.3）。
 */
export function detectPotentialOpportunity(curr: AttributionRequest): Finding | null {
  const opportunity = curr.potential;
  if (opportunity === undefined) return null;
  return makeFinding({
    type: "batch-candidate",
    callSite: curr.callSite,
    timestamp: curr.timestamp,
    costImpactUsd: uncachedInputCostUsd(curr.cost),
    potential: true,
    savingFactor: curr.savingFactor,
    confidence: "low",
    evidence: {
      kind: "batch-candidate",
      strategy: opportunity.strategy,
      assumption: opportunity.assumption,
      provider: curr.provider,
      model: curr.model,
      requestCostUsd: requestCostUsd(curr.cost),
    },
  });
}

/**
 * 归因主入口：把请求序列变成 findings 数组（纯函数，确定性）。
 *
 * 流程：
 * 1. 按时间升序稳定排序（窗口外的请求剔除）；
 * 2. 逐个 call site 维护「上一个请求」与「窗口内出现次数」；
 * 3. 依次判定 cold-start / prefix-drift / model-switch / idle-over-ttl /
 *    cache-disabled / potential 机会。
 *
 * 输出顺序：按请求时间先后，同一请求内按上面的判定顺序（稳定、可重复）。
 */
export function analyzeFindings(input: FindingsInput): Finding[] {
  const ttlTable = input.ttlTable ?? DEFAULT_CACHE_TTL_TABLE;
  const windowStartMs = input.windowStart === undefined ? undefined : tsMs(input.windowStart);

  const known = new Set<string>(input.priorCallSites ?? []);
  const inWindow: { request: AttributionRequest; index: number }[] = [];
  const ordered = input.requests
    .map((request, index) => ({ request, index }))
    .sort((a, b) => {
      const diff = tsMs(a.request.timestamp) - tsMs(b.request.timestamp);
      return diff !== 0 ? diff : a.index - b.index;
    });
  for (const item of ordered) {
    if (windowStartMs !== undefined && tsMs(item.request.timestamp) < windowStartMs) {
      // 窗口外的请求：只作为「历史存在过」的证据，不参与判定。
      known.add(item.request.callSite);
      continue;
    }
    inWindow.push(item);
  }

  const findings: Finding[] = [];
  const lastByCallSite = new Map<string, AttributionRequest>();
  const countByCallSite = new Map<string, number>();

  for (const { request } of inWindow) {
    const prev = lastByCallSite.get(request.callSite);
    const seen = countByCallSite.get(request.callSite) ?? 0;

    if (seen === 0 && !known.has(request.callSite)) {
      const cold = detectColdStart(request, 0);
      if (cold !== null) findings.push(cold);
    }
    if (prev !== undefined) {
      const drift = detectPrefixDrift(prev, request);
      if (drift !== null) findings.push(drift);
      const switched = detectModelSwitch(prev, request);
      if (switched !== null) findings.push(switched);
      const expired = detectIdleOverTtl(prev, request, ttlTable);
      if (expired !== null) findings.push(expired);
    }
    const disabled = detectCacheDisabled(request);
    if (disabled !== null) findings.push(disabled);
    const opportunity = detectPotentialOpportunity(request);
    if (opportunity !== null) findings.push(opportunity);

    lastByCallSite.set(request.callSite, request);
    countByCallSite.set(request.callSite, seen + 1);
  }

  return findings;
}

/**
 * 乘性复合一个 call site 上的节省：
 *
 * ```
 * savings(cs) = min( Σ impact_i , Σ costTotal_r ) × ( 1 − Π (1 − m_i) )
 * ```
 *
 * - `impact_i`：第 i 条 finding 的 `costImpactUsd`（受影响金额）；
 * - `costTotal_r`：涉及的**去重请求**的总金额（同一请求被多条 finding 命中时只算一次）；
 * - `m_i`：第 i 条 finding 的 `savingFactor`（0..1）。
 *
 * 即：多项节省按「剩余比例相乘」复合，不相加（docs/04 §3.3）。
 * 例：同一基线上两条各 50% 的节省 → 1 − 0.5 × 0.5 = 75%，不是 100%。
 */
function compoundSavings(group: readonly Finding[]): number {
  if (group.length === 0) return 0;
  let affected = 0;
  const requestTotals = new Map<string, number>();
  let residual = 1;
  for (const finding of group) {
    affected += finding.costImpactUsd;
    const key = `${finding.callSite}|${finding.timestamp}`;
    if (!requestTotals.has(key)) {
      requestTotals.set(key, finding.evidence.requestCostUsd);
    }
    residual *= 1 - clampFactor(finding.savingFactor);
  }
  let baseline = 0;
  for (const total of requestTotals.values()) baseline += total;
  const cap = Math.min(affected, baseline);
  return roundUsd(cap * (1 - residual));
}

/**
 * 汇总 findings 的金额影响。
 *
 * - `confirmedSavingsUsd`：**只**由 `potential = false` 的 finding 按上面的乘性复合公式算出；
 * - `potentialSavingsUsd`：potential 类（批处理 / 合并请求）单独算，
 *   恒为「不可引用」（do-not-quote）的上限值，不进确定节省额。
 *
 * 金额口径：目录估算（`cost.totalFromProvider = false`）。
 */
export function summarizeFindings(findings: readonly Finding[]): FindingsSummary {
  const confirmed = findings.filter((finding) => !finding.potential);
  const potential = findings.filter((finding) => finding.potential);
  return {
    confirmedSavingsUsd: compoundSavings(confirmed),
    potentialSavingsUsd: compoundSavings(potential),
    confirmedCount: confirmed.length,
    potentialCount: potential.length,
  };
}
