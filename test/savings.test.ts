/**
 * T-009 节省额计算与三档分档自检。
 * 运行：node --test test/savings.test.ts
 *
 * 覆盖验收点：
 * ① 同一 call site 两项 0.5 节省 → 乘性复合 1 − 0.5 × 0.5 = 0.75 基数（≠ 简单相加）；
 * ② formula 字符串含 token 量、单价、乘数三个要素（可核对）；
 * ③ 三档分档：minimax / deepseek / 通用各一例，系数与规则不同；
 * ④ potential / estimate 类不计入确定节省额合计；
 * ⑤ 纯函数确定性（两次调用 deepEqual）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SAVINGS_TIER_TABLE,
  compoundSavings,
  computeSavings,
  estimateBatchSavings,
  findingTier,
  savingsTier,
  summarizeSavings,
  type SavingsContext,
  type SavingsItem,
  type SavingsRates,
} from "../lib/savings.ts";
import type { Finding, FindingType } from "../lib/attribution.ts";

/** 固定单价解析器（注入，避免读盘 / 不依赖环境）。 */
const FIXED_RATES: SavingsRates = {
  inputPerM: 0.15,
  outputPerM: 0.6,
  cacheReadPerM: 0.015,
  cacheWritePerM: 0,
  source: "test",
  tierIndex: 0,
  timeMultiplier: 1,
};

function fixedRates(): SavingsRates {
  return { ...FIXED_RATES };
}

/** 合成一条 finding（字段与 lib/attribution.ts 的 Finding 对齐）。 */
function makeFinding(overrides: Partial<Finding> = {}): Finding {
  const type: FindingType = overrides.type ?? "prefix-drift";
  const provider = overrides.evidence?.provider ?? "minimax-cn";
  const model = overrides.evidence?.model ?? "MiniMax-M3.1-Flash";
  return {
    id: overrides.id ?? `${type}#cs-1#2026-12-11T00:00:00.000Z`,
    type,
    callSite: overrides.callSite ?? "cs-1",
    byteOffset: overrides.byteOffset,
    timestamp: overrides.timestamp ?? "2026-12-11T00:00:00.000Z",
    costImpactUsd: overrides.costImpactUsd ?? 0.001793,
    potential: overrides.potential ?? false,
    doNotQuote: overrides.doNotQuote ?? false,
    savingFactor: overrides.savingFactor ?? 1,
    confidence: overrides.confidence ?? "high",
    costBasis: "catalog-estimate",
    evidence: {
      kind: "prefix-drift",
      prefixBytes: 128,
      stablePrefixBytes: 4096,
      divergenceOffset: 128,
      volatileReason: "timestamp",
      provider,
      model,
      requestCostUsd: 0.002274,
    },
    ...overrides,
  };
}

const BASE_CTX: SavingsContext = {
  provider: "minimax-cn",
  model: "MiniMax-M3.1-Flash",
  usage: { inputTokens: 12000, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0 },
  resolveRates: () => fixedRates(),
};

test("① 同一 call site 多项节省按乘性复合（1−0.5×0.5=0.75），不相加", () => {
  const items: SavingsItem[] = [
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1" },
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1" },
  ];
  const compounded = compoundSavings(items);

  // 复合系数 = 1 − (1−0.5) × (1−0.5) = 0.75。
  assert.equal(compounded.factor, 0.75);
  assert.equal(compounded.baseUsd, 2);
  assert.equal(compounded.savingUsd, 1.5);

  // 简单相加会得到 base × (0.5 + 0.5) = 2 → 复合结果（1.5）≠ 简单相加。
  const naiveSimpleAdd = compounded.baseUsd * items.reduce((sum, item) => sum + item.multiplier, 0);
  assert.equal(naiveSimpleAdd, 2);
  assert.notEqual(compounded.savingUsd, naiveSimpleAdd);
  assert.ok(compounded.savingUsd < naiveSimpleAdd);

  // 不同 call site 的项互不相干 → 各自复合后相加（而不是跨 call site 相乘）。
  const acrossSites = compoundSavings([
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1" },
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-2" },
  ]);
  assert.equal(acrossSites.savingUsd, 1);
  assert.equal(acrossSites.groups.length, 2);
});

test("② formula 含 token 量 × 单价 × 乘数（可核对）", () => {
  const result = computeSavings(makeFinding(), BASE_CTX);

  // 12000 × $0.15/1M × 0.9 = $0.00162
  assert.equal(result.breakdown.multiplier, 0.9);
  assert.equal(result.savingUsd, 0.00162);
  assert.ok(result.formula.includes("12000"), result.formula);
  assert.ok(result.formula.includes("$0.15/1M"), result.formula);
  assert.ok(result.formula.includes("× 0.9"), result.formula);
  assert.ok(result.formula.includes("= $0.00162"), result.formula);

  // 明细可复算：tokens × 单价 × 乘数。
  const line = result.breakdown.lines[0];
  assert.equal(line.label, "inputTokens");
  assert.equal(line.tokens, 12000);
  assert.equal(line.ratePerM, 0.15);
  assert.equal(line.savingUsd, 0.00162);

  // 金额口径恒为「目录估算」。
  assert.equal(result.costBasis, "catalog-estimate");
  assert.equal(result.totalFromProvider, false);
});

test("②b 单价来自 lib/pricing.ts（minimax 目录价）时公式仍可核对", () => {
  const result = computeSavings(makeFinding(), {
    provider: "minimax-cn",
    model: "minimax-cn/MiniMax-M3.1-Flash",
    usage: { inputTokens: 12000 },
    priceOptions: { allowDisk: false },
  });

  // MiniMax-M3.1-Flash 兜底目录价：input $0.1494 / 1M → 12000 × 0.1494/1M × 0.9 = $0.001614。
  assert.equal(result.breakdown.lines[0].ratePerM, 0.1494);
  assert.equal(result.savingUsd, 0.001614);
  assert.ok(result.formula.includes("$0.1494/1M"), result.formula);
  assert.ok(result.formula.includes("12000"), result.formula);
  assert.ok(result.formula.includes("× 0.9"), result.formula);
});

test("③ 三档分档：minimax / deepseek / 通用 系数与规则不同", () => {
  const minimax = savingsTier("minimax-cn");
  const deepseek = savingsTier("deepseek");
  const generic = savingsTier("openai");

  assert.equal(minimax.key, "minimax");
  assert.equal(deepseek.key, "deepseek");
  assert.equal(generic.key, "generic");

  // 系数各不相同。
  assert.equal(minimax.determined.coefficient, 0.9);
  assert.equal(deepseek.determined.coefficient, 0.98);
  assert.equal(generic.determined.coefficient, 0.8);
  assert.notEqual(minimax.determined.coefficient, deepseek.determined.coefficient);
  assert.notEqual(deepseek.determined.coefficient, generic.determined.coefficient);
  assert.notEqual(minimax.determined.coefficient, generic.determined.coefficient);

  // 规则各自不同：minimax 讲缓存命中提升 + 稳定前缀复用；deepseek 另有峰谷时段迁移。
  assert.ok(minimax.determined.rules.some((rule) => rule.includes("稳定前缀复用")));
  assert.ok(deepseek.determined.rules.some((rule) => rule.includes("0.02×")));
  assert.ok(deepseek.estimate.rules.some((rule) => rule.includes("峰谷时段迁移")));
  assert.equal(deepseek.estimate.coefficient, 0.25);
  assert.equal(minimax.estimate.coefficient, 0.5);
  assert.equal(generic.estimate.coefficient, 0.5);
  assert.notEqual(minimax.estimate.rules.join("|"), generic.estimate.rules.join("|"));

  // 三个 provider 的三档系数互不相同（potential 档同为上限口径 1）。
  assert.equal(minimax.potential.coefficient, 1);
  assert.equal(deepseek.potential.coefficient, 1);
  assert.equal(generic.potential.coefficient, 1);

  // 分档表可注入（测试用替身不改动默认表）。
  const custom = {
    ...DEFAULT_SAVINGS_TIER_TABLE,
    generic: {
      ...DEFAULT_SAVINGS_TIER_TABLE.generic,
      determined: { ...DEFAULT_SAVINGS_TIER_TABLE.generic.determined, coefficient: 0.42 },
    },
  };
  assert.equal(savingsTier("anthropic", custom).determined.coefficient, 0.42);
  assert.equal(savingsTier("anthropic").determined.coefficient, 0.8);
});

test("④ potential / estimate 类不计入确定节省额合计", () => {
  const determined = computeSavings(makeFinding(), BASE_CTX);

  const potential = computeSavings(
    makeFinding({
      id: "model-switch#cs-1#2026-12-11T00:00:00.000Z",
      type: "model-switch",
      potential: true,
      doNotQuote: true,
      costImpactUsd: 0.002274,
    }),
    { ...BASE_CTX, tier: "potential" },
  );
  assert.equal(potential.tier, "potential");
  assert.equal(potential.potential, true);
  assert.equal(potential.doNotQuote, true);

  const batch = estimateBatchSavings(
    makeFinding({
      id: "batch-candidate#cs-1#2026-12-11T00:00:00.000Z",
      type: "batch-candidate",
      potential: true,
      doNotQuote: true,
    }),
    BASE_CTX,
  );
  assert.equal(batch.tier, "estimate");
  assert.equal(batch.potential, true);
  assert.equal(batch.doNotQuote, true);
  assert.ok(batch.rules.some((rule) => rule.includes("无人等待")));

  const summary = summarizeSavings([determined, potential, batch]);

  // 确定节省额只由 determined 档得出。
  assert.equal(summary.confirmedUsd, determined.savingUsd);
  assert.notEqual(summary.confirmedUsd, potential.savingUsd);
  assert.ok(summary.potentialUsd > 0);
  assert.ok(summary.estimateUsd > 0);
  assert.equal(summary.costBasis, "catalog-estimate");

  // 直接复合时：estimate / potential 档默认不计入。
  const items: SavingsItem[] = [
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1", tier: "determined" },
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1", tier: "estimate" },
    { amountUsd: 1, multiplier: 0.5, callSite: "cs-1", tier: "potential" },
  ];
  const confirmedOnly = compoundSavings(items);
  assert.equal(confirmedOnly.itemCount, 1);
  assert.equal(confirmedOnly.savingUsd, 0.5);
  assert.equal(compoundSavings(items, { tiers: ["potential"] }).savingUsd, 0.5);
});

test("⑤ 纯函数确定性：两次调用 deepEqual", () => {
  const finding = makeFinding();
  const first = computeSavings(finding, BASE_CTX);
  const second = computeSavings(finding, BASE_CTX);
  assert.deepEqual(first, second);

  const batch = makeFinding({ type: "batch-candidate", potential: true, doNotQuote: true });
  assert.deepEqual(estimateBatchSavings(batch, BASE_CTX), estimateBatchSavings(batch, BASE_CTX));
  assert.deepEqual(compoundSavings([{ amountUsd: 1, multiplier: 0.5, callSite: "cs-1" }]), {
    ...compoundSavings([{ amountUsd: 1, multiplier: 0.5, callSite: "cs-1" }]),
  });
});

test("档位判定：batch → estimate，potential → potential，其余 → determined", () => {
  assert.equal(findingTier(makeFinding()), "determined");
  assert.equal(
    findingTier(makeFinding({ type: "batch-candidate", potential: true, doNotQuote: true })),
    "estimate",
  );
  assert.equal(
    findingTier(makeFinding({ type: "model-switch", potential: true, doNotQuote: true })),
    "potential",
  );
});
