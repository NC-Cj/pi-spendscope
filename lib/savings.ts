/**
 * 节省额计算与三档分档 —— 把 lib/attribution.ts 的 findings 换算成**可核对的节省额**，
 * 并按 provider 各自规则分档（minimax / deepseek / 通用）。
 *
 * 约定来源：
 * - 节省额公式与「同一 call site 多项节省按乘性复合，不相加」：docs/04-设计方案.md §3.3；
 * - 三档输出（determined / estimate / potential，potential 为 do-not-quote）：docs/04 §3.3；
 * - provider 差异（Anthropic 系与 OpenAI 系语义分开、deepseek 峰谷时段）：
 *   docs/04 §3.3 + lib/pricing.ts（只读依赖）；
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6、AGENTS.md。
 *
 * 本模块是**纯函数**（无 IO、不联网）：
 * - 单价来自 lib/pricing.ts 的计价结果（`resolveRates` 可注入，便于测试）；
 * - provider 分档规则写成**可注入的常量表**（{@link DEFAULT_SAVINGS_TIER_TABLE}）；
 * - 一切金额都带 `costBasis = "catalog-estimate"`，且 `totalFromProvider = false`。
 *
 * 公式形态（人能拿计算器复核）：
 * ```
 * inputTokens 12000 × $0.1494/1M × 0.9 = $0.001613
 * ```
 * 即 **token 量 × 单价 × 乘数**；乘数 = provider 分档系数 × finding 的 savingFactor。
 */
import { roundUsd, type Finding, type FindingType } from "./attribution.ts";
import { computeCost, type ResolvePriceOptions } from "./pricing.ts";

/** 节省额三档（docs/04 §3.3）。 */
export type SavingsTier = "determined" | "estimate" | "potential";

/** 三档的展示顺序（determined → estimate → potential）。 */
export const SAVINGS_TIERS: readonly SavingsTier[] = ["determined", "estimate", "potential"];

/** 金额口径标记：恒为「目录估算」。 */
export const SAVINGS_COST_BASIS = "catalog-estimate" as const;

/** provider 分档键。 */
export type ProviderSavingsKey = "minimax" | "deepseek" | "generic";

/** 单档规则（provider × 档）。 */
export interface ProviderTierRule {
  /** 档位。 */
  tier: SavingsTier;
  /**
   * 节省系数（0..1）：乘在「受影响金额（tokens × 单价）」上。
   *
   * - determined：缓存命中提升 + 稳定前缀复用（provider 各自的缓存折扣语义）；
   * - estimate：依赖可检验假设（如 Batch 的「无人等待」、deepseek 的峰谷迁移）；
   * - potential：换更便宜模型的成本差**上限**（do-not-quote）。
   */
  coefficient: number;
  /** 适用规则（人类可读）。 */
  rules: readonly string[];
  /** 系数依据（目录价 / 文档条款），可核对。 */
  basis: string;
}

/** provider 各自的节省分档表项。 */
export interface ProviderSavingsProfile {
  /** 分档键。 */
  key: ProviderSavingsKey;
  /** 规范化的 provider 名（匹配用）。 */
  provider: string;
  /** 展示名。 */
  label: string;
  /** determined 档规则。 */
  determined: ProviderTierRule;
  /** estimate 档规则。 */
  estimate: ProviderTierRule;
  /** potential 档规则。 */
  potential: ProviderTierRule;
}

/** provider 分档表（可注入，便于测试与后续按 provider 细分）。 */
export type SavingsTierTable = Record<ProviderSavingsKey, ProviderSavingsProfile>;

/**
 * 默认分档表。
 *
 * - **minimax**（minimax-cn）：缓存命中提升系数 0.9 —— MiniMax-M3.1-Flash 目录价
 *   cacheRead $0.0149 / 1M 对 input $0.1494 / 1M（恰为 0.1×）→ 命中缓存省 0.9×input；
 *   estimate 为 Batch 全项 × 0.5（依赖「无人等待」假设）。
 * - **deepseek**：缓存命中提升系数 0.98 —— deepseek-flash 目录价 cacheRead $0.006 / 1M
 *   对 input $0.3 / 1M（0.02×）→ 命中缓存省 0.98×input；
 *   estimate 为 Batch 0.5 × 峰谷迁移 0.5 = 0.25（off-peak 单价恰为 peak 的一半，
 *   峰时段 UTC 01–04 / 06–10，见 lib/pricing.ts 的 PEAK_UTC_WINDOWS）。
 * - **generic**（其它 provider）：保守档 0.8（不假定具体 provider 的缓存折扣）。
 *
 * 三档的 potential 均为「上限口径」（最多省掉全部受影响金额）且 **do-not-quote**。
 */
export const DEFAULT_SAVINGS_TIER_TABLE: SavingsTierTable = {
  minimax: {
    key: "minimax",
    provider: "minimax",
    label: "MiniMax（minimax-cn）",
    determined: {
      tier: "determined",
      coefficient: 0.9,
      rules: [
        "缓存命中提升：cacheRead 计价为 input 的 0.1×（目录价 $0.0149 vs $0.1494 / 1M）",
        "稳定前缀复用：修复前缀漂移后按 cacheRead 计价，不再按 input 全额计价",
      ],
      basis: "MiniMax-M3.1-Flash 目录价 cacheRead/input = 0.1 → 命中缓存省 0.9×input",
    },
    estimate: {
      tier: "estimate",
      coefficient: 0.5,
      rules: ["Batch 全项 × 0.5（依赖「无人等待」假设：后台子代理 / 预取 / 非交互）"],
      basis: "docs/04 §3.3：Batch 全项 × 0.5",
    },
    potential: {
      tier: "potential",
      coefficient: 1,
      rules: ["换更便宜模型的成本差上限（do-not-quote：只给上限与验证方法）"],
      basis: "上限口径：最多省掉全部受影响金额",
    },
  },
  deepseek: {
    key: "deepseek",
    provider: "deepseek",
    label: "DeepSeek",
    determined: {
      tier: "determined",
      coefficient: 0.98,
      rules: [
        "缓存命中提升：cacheRead 计价为 input 的 0.02×（目录价 $0.006 vs $0.3 / 1M）",
        "稳定前缀复用：同前缀请求复用 cacheRead",
      ],
      basis: "deepseek-flash 目录价 cacheRead/input = 0.02 → 命中缓存省 0.98×input",
    },
    estimate: {
      tier: "estimate",
      coefficient: 0.25,
      rules: [
        "Batch 全项 × 0.5（依赖「无人等待」假设）",
        "峰谷时段迁移：off-peak 单价 = peak 的 0.5（UTC 01–04 / 06–10 为峰）",
      ],
      basis: "Batch 0.5 × off-peak 0.5 = 0.25（docs/04 §3.3 + pricing 峰谷时段）",
    },
    potential: {
      tier: "potential",
      coefficient: 1,
      rules: ["换更便宜模型的成本差上限（do-not-quote：只给上限与验证方法）"],
      basis: "上限口径：最多省掉全部受影响金额",
    },
  },
  generic: {
    key: "generic",
    provider: "generic",
    label: "通用（其它 provider）",
    determined: {
      tier: "determined",
      coefficient: 0.8,
      rules: [
        "缓存命中提升：按通用保守档 0.8×input 计价（不假定具体 provider 的缓存折扣）",
      ],
      basis: "通用保守系数 0.8",
    },
    estimate: {
      tier: "estimate",
      coefficient: 0.5,
      rules: [
        "Batch 全项 × 0.5（通用口径；依赖「无人等待」假设：后台子代理 / 预取 / 非交互）",
        "不套用 provider 专属的峰谷时段迁移（通用档无时段定价信息）",
      ],
      basis: "docs/04 §3.3：Batch 全项 × 0.5",
    },
    potential: {
      tier: "potential",
      coefficient: 1,
      rules: ["换更便宜模型的成本差上限（do-not-quote：只给上限与验证方法）"],
      basis: "上限口径：最多省掉全部受影响金额",
    },
  },
};

/** provider 名归一化（小写、去空白）。 */
function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

/**
 * 取 provider 的分档表项。
 *
 * 匹配规则：provider 名里含 `minimax` → minimax 档；含 `deepseek` → deepseek 档；
 * 其余（含空串）→ generic 档。**不臆造**未知 provider 的专属系数。
 */
export function savingsTier(
  provider: string,
  table: SavingsTierTable = DEFAULT_SAVINGS_TIER_TABLE,
): ProviderSavingsProfile {
  const normalized = normalizeProvider(provider);
  if (normalized.includes("minimax")) return table.minimax;
  if (normalized.includes("deepseek")) return table.deepseek;
  return table.generic;
}

/** 从 finding 判定档位（docs/04 §3.3）。 */
export function findingTier(finding: Finding): SavingsTier {
  // batch-candidate 是「依赖可检验假设」的 estimate 档（文案明示「无人等待」）。
  if (finding.type === "batch-candidate") return "estimate";
  // 其余 potential 类（换模型等）→ potential 档（do-not-quote）。
  if (finding.potential === true) return "potential";
  return "determined";
}

/** 单价解析结果（USD / 1M tokens；已是分档 / 时段生效后的单价）。 */
export interface SavingsRates {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
  /** 价格来源（pi-catalog / user-override / models-dev / fallback）。 */
  source: string;
  /** 命中长上下文档的序号（0 = 基础档）。 */
  tierIndex: number;
  /** 时段乘数（1 或 0.5；不适用时段定价时为 1）。 */
  timeMultiplier: number;
}

/** 单价解析入参。 */
export interface SavingsRateQuery {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 计价时刻（deepseek 峰谷判定）。 */
  at?: Date;
  /** 透传给 lib/pricing.ts 的解析选项（目录注入 / 用户覆盖 / 路径）。 */
  options?: ResolvePriceOptions;
}

/** 可注入的单价解析器（默认走 lib/pricing.ts 的 computeCost）。 */
export type SavingsRateResolver = (query: SavingsRateQuery) => SavingsRates;

/**
 * 默认单价解析器：走 lib/pricing.ts 的 `computeCost()`，
 * 因此长上下文档（tiers）与 deepseek 峰谷时段都已生效（单价是**生效后**的单价）。
 */
export const resolveRatesFromPricing: SavingsRateResolver = (query) => {
  const result = computeCost({
    modelId: query.modelId,
    inputTokens: query.inputTokens,
    outputTokens: query.outputTokens,
    cacheReadTokens: query.cacheReadTokens,
    cacheWriteTokens: query.cacheWriteTokens,
    at: query.at,
    options: query.options,
  });
  return {
    inputPerM: result.breakdown.input.ratePerM,
    outputPerM: result.breakdown.output.ratePerM,
    cacheReadPerM: result.breakdown.cacheRead.ratePerM,
    cacheWritePerM: result.breakdown.cacheWrite.ratePerM,
    source: result.source,
    tierIndex: result.tier.index,
    timeMultiplier: result.breakdown.timeMultiplier,
  };
};

/** 本次请求的 token 用量（公式里的 token 量来源）。 */
export interface SavingsUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** computeSavings 的上下文。 */
export interface SavingsContext {
  /** provider（缺省取 finding.evidence.provider）。 */
  provider?: string;
  /** model（缺省取 finding.evidence.model）。 */
  model?: string;
  /** token 用量（公式的 token 量来源；必填）。 */
  usage: SavingsUsage;
  /** 可注入的单价解析器（缺省 {@link resolveRatesFromPricing}）。 */
  resolveRates?: SavingsRateResolver;
  /** 透传给 lib/pricing.ts 的解析选项。 */
  priceOptions?: ResolvePriceOptions;
  /** 计价时刻（deepseek 峰谷判定）。 */
  at?: Date;
  /** provider 分档表（可注入）。 */
  tierTable?: SavingsTierTable;
  /** 覆盖 finding 推出的档位（estimateBatchSavings 用）。 */
  tier?: SavingsTier;
}

/** 节省额明细的一行（tokens × 单价 × 乘数）。 */
export interface SavingsLine {
  /** token 桶名（inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens）。 */
  label: string;
  /** token 量。 */
  tokens: number;
  /** 单价（USD / 1M tokens）。 */
  ratePerM: number;
  /** 该行的受影响金额（tokens × 单价）。 */
  costUsd: number;
  /** 该行的节省额（受影响金额 × 乘数）。 */
  savingUsd: number;
}

/** 节省额明细。 */
export interface SavingsBreakdown {
  /**
   * 受影响范围：
   * - `input-side`：未命中缓存的输入侧（input + cacheWrite），与 attribution 的
   *   `costImpactUsd` 口径一致；
   * - `full`：全项（input + output + cacheRead + cacheWrite），用于 Batch / 换模型。
   */
  scope: "input-side" | "full";
  /** 受影响 token 总量。 */
  tokens: number;
  /** provider 分档系数。 */
  coefficient: number;
  /** finding 级节省因子（0..1）。 */
  findingFactor: number;
  /** 合计乘数 = coefficient × findingFactor。 */
  multiplier: number;
  /** 金额上限（受 finding 的受影响金额 / 请求总额约束）。 */
  capUsd: number;
  /** 逐项明细。 */
  lines: SavingsLine[];
}

/** 单条 finding 的节省额结果。 */
export interface SavingsResult {
  /** finding id（原样回指 lib/attribution.ts）。 */
  findingId: string;
  /** finding 类型。 */
  findingType: FindingType;
  /** call site（同一 call site 的多项节省按乘性复合）。 */
  callSite: string;
  /** 节省额档位。 */
  tier: SavingsTier;
  /** provider（归一化前原值）。 */
  provider: string;
  /** provider 分档键（minimax / deepseek / generic）。 */
  providerKey: ProviderSavingsKey;
  /** model。 */
  model: string;
  /** 节省额（USD，目录估算口径）。 */
  savingUsd: number;
  /** 可核对的公式：token 量 × 单价 × 乘数。 */
  formula: string;
  /** 节省额明细。 */
  breakdown: SavingsBreakdown;
  /** 适用规则（来自 provider 分档表）。 */
  rules: readonly string[];
  /** 系数依据。 */
  basis: string;
  /** 是否 potential（estimate / potential 档恒为 true）。 */
  potential: boolean;
  /** 是否禁止引用金额（do-not-quote；非 determined 档恒为 true）。 */
  doNotQuote: boolean;
  /** 币种。 */
  currency: "USD";
  /** 口径：目录估算。 */
  costBasis: typeof SAVINGS_COST_BASIS;
  /** 金额不是 provider 实报值。 */
  totalFromProvider: false;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function clamp01(value: unknown): number {
  const factor = num(value);
  if (factor <= 0) return 0;
  if (factor >= 1) return 1;
  return factor;
}

/** 数字格式化：去掉浮点噪声与多余小数位（0.14940000000000002 → 0.1494）。 */
function fmt(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(6)));
}

/**
 * 计算单条 finding 的节省额。
 *
 * 步骤：
 * 1. 定档（finding 类型 / `ctx.tier` 覆盖）；
 * 2. 取 provider 分档表项 → 节省系数；
 * 3. 解析单价（默认走 lib/pricing.ts，可注入）；
 * 4. 按档位选受影响范围（determined = 输入侧；estimate / potential = 全项）；
 * 5. 节省额 = Σ(tokens × 单价) × 乘数，并按受影响金额 / 请求总额封顶；
 * 6. 产出可核对公式 `token 量 × 单价 × 乘数 = $金额`。
 *
 * 纯函数：相同输入两次调用结果 deepEqual。
 */
export function computeSavings(finding: Finding, ctx: SavingsContext): SavingsResult {
  const usage = ctx.usage;
  if (usage === undefined || usage === null) {
    throw new Error("savings.computeSavings: 缺少 ctx.usage（token 量无法核对公式）");
  }

  const provider = ctx.provider ?? finding.evidence.provider;
  const model = ctx.model ?? finding.evidence.model;
  const tier = ctx.tier ?? findingTier(finding);
  const table = ctx.tierTable ?? DEFAULT_SAVINGS_TIER_TABLE;
  const profile = savingsTier(provider, table);
  const rule = profile[tier];

  const coefficient = clamp01(rule.coefficient);
  const findingFactor = clamp01(finding.savingFactor);
  const multiplier = coefficient * findingFactor;

  const inputTokens = num(usage.inputTokens);
  const outputTokens = num(usage.outputTokens);
  const cacheReadTokens = num(usage.cacheReadTokens);
  const cacheWriteTokens = num(usage.cacheWriteTokens);

  const resolveRates = ctx.resolveRates ?? resolveRatesFromPricing;
  const rates = resolveRates({
    modelId: model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    at: ctx.at,
    options: ctx.priceOptions,
  });

  const scope: "input-side" | "full" = tier === "determined" ? "input-side" : "full";
  const specs: { label: string; tokens: number; ratePerM: number }[] = [
    { label: "inputTokens", tokens: inputTokens, ratePerM: num(rates.inputPerM) },
  ];
  if (scope === "full") {
    specs.push({ label: "outputTokens", tokens: outputTokens, ratePerM: num(rates.outputPerM) });
    specs.push({
      label: "cacheReadTokens",
      tokens: cacheReadTokens,
      ratePerM: num(rates.cacheReadPerM),
    });
  }
  specs.push({
    label: "cacheWriteTokens",
    tokens: cacheWriteTokens,
    ratePerM: num(rates.cacheWritePerM),
  });

  const lines: SavingsLine[] = [];
  for (const spec of specs) {
    if (spec.tokens <= 0) continue;
    const costUsd = (spec.tokens * spec.ratePerM) / 1_000_000;
    lines.push({
      label: spec.label,
      tokens: spec.tokens,
      ratePerM: spec.ratePerM,
      costUsd: roundUsd(costUsd),
      savingUsd: roundUsd(costUsd * multiplier),
    });
  }

  const gross = roundUsd(lines.reduce((sum, line) => sum + line.savingUsd, 0));
  // 封顶：determined 档受 finding 的「受影响金额」约束；其余档受请求总额约束。
  const capUsd =
    tier === "determined" ? num(finding.costImpactUsd) : num(finding.evidence.requestCostUsd);
  const capped = capUsd > 0 && gross > capUsd;
  const savingUsd = roundUsd(capped ? capUsd : gross);

  const multiplierText =
    findingFactor === 1 ? fmt(coefficient) : `${fmt(coefficient)} × ${fmt(findingFactor)}`;
  const formulaParts = lines.map(
    (line) => `${line.label} ${line.tokens} × $${fmt(line.ratePerM)}/1M × ${multiplierText}`,
  );
  let formula =
    formulaParts.length > 0 ? `${formulaParts.join(" + ")} = $${fmt(savingUsd)}` : "$0";
  if (capped) formula += ` (capped by affected amount $${fmt(capUsd)})`;

  return {
    findingId: finding.id,
    findingType: finding.type,
    callSite: finding.callSite,
    tier,
    provider,
    providerKey: profile.key,
    model,
    savingUsd,
    formula,
    breakdown: {
      scope,
      tokens: lines.reduce((sum, line) => sum + line.tokens, 0),
      coefficient,
      findingFactor,
      multiplier: roundUsd(multiplier),
      capUsd: roundUsd(capUsd),
      lines,
    },
    rules: rule.rules,
    basis: rule.basis,
    potential: tier !== "determined",
    doNotQuote: tier !== "determined",
    currency: "USD",
    costBasis: SAVINGS_COST_BASIS,
    totalFromProvider: false,
  };
}

/**
 * Batch 候选的节省额估算：**固定 estimate 档**（依赖「无人等待」假设）。
 *
 * - 档位恒为 `estimate`，`potential = true`、`doNotQuote = true`；
 * - **不计入确定节省额**（确定节省额只由 determined 档复合得出）；
 * - 系数取 provider 分档表的 estimate 档（minimax / generic 0.5；
 *   deepseek 0.25 = Batch 0.5 × off-peak 0.5）。
 */
export function estimateBatchSavings(finding: Finding, ctx: SavingsContext): SavingsResult {
  const result = computeSavings(finding, { ...ctx, tier: "estimate" });
  return { ...result, tier: "estimate", potential: true, doNotQuote: true };
}

/** 参与复合的一项节省（金额基数 + 节省比例因子）。 */
export interface SavingsItem {
  /** 受影响金额基数（USD，目录估算口径）。 */
  amountUsd: number;
  /** 节省比例因子（0..1）：如 finding.savingFactor。 */
  multiplier: number;
  /** call site（同一 call site 的项乘性复合，不相加）。 */
  callSite?: string;
  /** 档位（缺省 determined）。 */
  tier?: SavingsTier;
  /** 金额上限（可选）：如去重后的请求总额；与基数取小。 */
  capUsd?: number;
}

/** 单个 call site 的复合结果。 */
export interface CompoundGroup {
  callSite: string;
  /** 复合系数 = 1 − Π(1 − m_i)。 */
  factor: number;
  /** 基数（受上限约束）。 */
  baseUsd: number;
  /** 节省额。 */
  savingUsd: number;
  /** 参与复合的项数。 */
  itemCount: number;
}

/** 复合结果。 */
export interface CompoundResult {
  /** 节省额（USD，目录估算口径）。 */
  savingUsd: number;
  /** 复合系数（1 − Π(1 − m_i)；跨 call site 时为加权平均）。 */
  factor: number;
  /** 基数合计。 */
  baseUsd: number;
  /** 参与复合的项数。 */
  itemCount: number;
  /** 逐 call site 的复合明细。 */
  groups: CompoundGroup[];
  /** 口径：目录估算。 */
  costBasis: typeof SAVINGS_COST_BASIS;
}

/** compoundSavings 的选项。 */
export interface CompoundSavingsOptions {
  /** 计入的档位（缺省只计 determined：estimate / potential 不计入确定节省额）。 */
  tiers?: readonly SavingsTier[];
}

/**
 * 同一 call site 的多项节省**乘性复合**（不相加）：
 *
 * ```
 * savings(cs) = base × ( 1 − Π (1 − m_i) )
 * ```
 *
 * 例：同一基线上两项各 50% 的节省 → `1 − 0.5 × 0.5 = 0.75`，
 * 而**不是** `0.5 + 0.5 = 1`（简单相加会高估）。
 *
 * - `base`：该 call site 的金额基数 = `min(Σ 受影响金额, Σ 上限)`（有上限时取小）；
 * - `m_i`：第 i 项的节省比例因子（0..1）。
 *
 * 跨 call site 的项互不相干 → 各自复合后再相加。
 */
export function compoundSavings(
  items: readonly SavingsItem[],
  options: CompoundSavingsOptions = {},
): CompoundResult {
  const tiers = options.tiers ?? (["determined"] as const);
  const grouped = new Map<string, SavingsItem[]>();
  for (const item of items) {
    const tier = item.tier ?? "determined";
    if (!tiers.includes(tier)) continue;
    const key = item.callSite ?? "";
    const bucket = grouped.get(key);
    if (bucket === undefined) grouped.set(key, [item]);
    else bucket.push(item);
  }

  const groups: CompoundGroup[] = [];
  let savingUsd = 0;
  let baseUsd = 0;
  let itemCount = 0;

  for (const [callSite, group] of grouped) {
    let residual = 1;
    let amount = 0;
    let cap = 0;
    let hasCap = true;
    for (const item of group) {
      residual *= 1 - clamp01(item.multiplier);
      amount += num(item.amountUsd);
      if (item.capUsd === undefined) hasCap = false;
      else cap += num(item.capUsd);
    }
    const base = hasCap ? Math.min(amount, cap) : amount;
    const groupSaving = roundUsd(base * (1 - residual));
    groups.push({
      callSite,
      factor: roundUsd(1 - residual),
      baseUsd: roundUsd(base),
      savingUsd: groupSaving,
      itemCount: group.length,
    });
    savingUsd += groupSaving;
    baseUsd += base;
    itemCount += group.length;
  }

  return {
    savingUsd: roundUsd(savingUsd),
    factor: baseUsd > 0 ? roundUsd(savingUsd / baseUsd) : 0,
    baseUsd: roundUsd(baseUsd),
    itemCount,
    groups,
    costBasis: SAVINGS_COST_BASIS,
  };
}

/** 汇总结果（三档分开，确定节省额只由 determined 档复合得出）。 */
export interface SavingsSummary {
  /** 确定节省额（determined 档，乘性复合；USD，目录估算口径）。 */
  confirmedUsd: number;
  /** estimate 档金额（依赖假设，不计入确定节省额）。 */
  estimateUsd: number;
  /** potential 档金额（do-not-quote）。 */
  potentialUsd: number;
  /** 口径：目录估算。 */
  costBasis: typeof SAVINGS_COST_BASIS;
}

/**
 * 把一批 computeSavings 结果按档位汇总。
 *
 * - `confirmedUsd`：**只**由 determined 档按「同一 call site 乘性复合」得出；
 * - `estimateUsd` / `potentialUsd`：分别复合 estimate / potential 档，**不**计入确定节省额。
 */
export function summarizeSavings(results: readonly SavingsResult[]): SavingsSummary {
  const items = results.map((result) => ({
    amountUsd: result.breakdown.lines.reduce((sum, line) => sum + line.costUsd, 0),
    multiplier: result.breakdown.multiplier,
    callSite: result.callSite,
    tier: result.tier,
  }));
  const confirmed = compoundSavings(items, { tiers: ["determined"] });
  const estimate = compoundSavings(items, { tiers: ["estimate"] });
  const potential = compoundSavings(items, { tiers: ["potential"] });
  return {
    confirmedUsd: confirmed.savingUsd,
    estimateUsd: estimate.savingUsd,
    potentialUsd: potential.savingUsd,
    costBasis: SAVINGS_COST_BASIS,
  };
}
