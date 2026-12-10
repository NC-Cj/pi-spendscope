/**
 * T-008 定价层自检：长上下文档（tiers）计价 + deepseek 峰/谷时段定价 + 价格来源标注。
 * 运行：node --test test/pricing.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  OFF_PEAK_MULTIPLIER,
  PEAK_UTC_WINDOWS,
  computeCost,
  parseCatalogDocument,
  parseUserPrices,
  resolvePrice,
  resolveTier,
  resolveTimeTier,
  type CatalogPriceEntry,
  type ResolvePriceOptions,
} from "../lib/pricing.ts";

/** 假目录：分档模型（200k / 1M 两档）+ deepseek 系列（带分档、同时适用峰谷定价）。 */
const CATALOG: readonly CatalogPriceEntry[] = [
  {
    id: "tiered-model",
    provider: "testprov",
    contextWindow: 2_000_000,
    rates: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1, cacheWritePerM: 1.25 },
    tiers: [
      { inputTokensAbove: 200_000, inputPerM: 2, outputPerM: 4, cacheReadPerM: 0.2, cacheWritePerM: 2.5 },
      { inputTokensAbove: 1_000_000, inputPerM: 4, outputPerM: 8, cacheReadPerM: 0.4, cacheWritePerM: 5 },
    ],
  },
  {
    id: "deepseek-flash",
    provider: "deepseek",
    contextWindow: 1_000_000,
    rates: { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 },
    tiers: [
      { inputTokensAbove: 200_000, inputPerM: 0.6, outputPerM: 2.4, cacheReadPerM: 0.012, cacheWritePerM: 0 },
      { inputTokensAbove: 1_000_000, inputPerM: 1.2, outputPerM: 4.8, cacheReadPerM: 0.024, cacheWritePerM: 0 },
    ],
  },
];

/** 只用注入目录、不读盘。 */
function opts(extra: Partial<ResolvePriceOptions> = {}): ResolvePriceOptions {
  return { catalog: CATALOG, allowDisk: false, ...extra };
}

test("长上下文按 tiers 档位计价：200k 档与 1M 档单价各自生效", () => {
  // 恰好 200k：不触发任何分档（Pi 口径为「严格大于门槛」）。
  const base = computeCost({
    modelId: "testprov/tiered-model",
    inputTokens: 200_000,
    outputTokens: 1_000,
    options: opts(),
  });
  assert.equal(base.tier.index, 0);
  assert.equal(base.tier.inputTokensAbove, 0);
  assert.equal(base.breakdown.tierInputTokensAbove, 0);
  assert.equal(base.breakdown.input.ratePerM, 1);
  assert.equal(base.breakdown.output.ratePerM, 2);

  // 200k 档：输入 200001 → 命中门槛 200000 的档位。
  const tier200k = computeCost({
    modelId: "testprov/tiered-model",
    inputTokens: 200_001,
    outputTokens: 1_000,
    cacheReadTokens: 10_000,
    options: opts(),
  });
  assert.equal(tier200k.tier.index, 1);
  assert.equal(tier200k.tier.inputTokensAbove, 200_000);
  assert.equal(tier200k.breakdown.tierInputTokens, 200_001 + 10_000);
  assert.equal(tier200k.breakdown.input.ratePerM, 2);
  assert.equal(tier200k.breakdown.output.ratePerM, 4);
  assert.equal(tier200k.breakdown.cacheRead.ratePerM, 0.2);

  // 1M 档：输入 1000001 → 命中门槛 1000000 的档位。
  const tier1M = computeCost({
    modelId: "testprov/tiered-model",
    inputTokens: 1_000_001,
    outputTokens: 1_000,
    options: opts(),
  });
  assert.equal(tier1M.tier.index, 2);
  assert.equal(tier1M.tier.inputTokensAbove, 1_000_000);
  assert.equal(tier1M.breakdown.input.ratePerM, 4);
  assert.equal(tier1M.breakdown.output.ratePerM, 8);

  // 长上下文档单价高于短上下文档单价。
  assert.ok(tier200k.breakdown.input.ratePerM > base.breakdown.input.ratePerM);
  assert.ok(tier1M.breakdown.input.ratePerM > tier200k.breakdown.input.ratePerM);

  // 明细可核对：tokens × 单价（USD per 1M tokens）。
  assert.equal(
    tier200k.breakdown.input.cost,
    (tier200k.breakdown.input.tokens * tier200k.breakdown.input.ratePerM) / 1_000_000,
  );
  assert.equal(
    tier200k.costUsd,
    tier200k.breakdown.input.cost +
      tier200k.breakdown.output.cost +
      tier200k.breakdown.cacheRead.cost +
      tier200k.breakdown.cacheWrite.cost,
  );
});

test("档位区间标签：≤200k / ≤1M / >1M", () => {
  assert.equal(resolveTier(200_000).band, "≤200k");
  assert.equal(resolveTier(200_001).band, "≤1M");
  assert.equal(resolveTier(1_000_000).band, "≤1M");
  assert.equal(resolveTier(1_000_001).band, ">1M");
});

test("deepseek 峰/谷按 UTC 判定：峰价恰为非峰两倍", () => {
  const peakAt = new Date("2026-12-10T02:00:00Z"); // 北京时间 10:00（峰）
  const offPeakAt = new Date("2026-12-10T12:00:00Z"); // 北京时间 20:00（非峰）

  assert.equal(resolveTimeTier("deepseek/deepseek-flash", peakAt), "peak");
  assert.equal(resolveTimeTier("deepseek/deepseek-flash", offPeakAt), "off-peak");

  const peak = resolvePrice("deepseek/deepseek-flash", opts({ at: peakAt }));
  const offPeak = resolvePrice("deepseek/deepseek-flash", opts({ at: offPeakAt }));

  // 目录里只有 peak 价（0.30 / 1.20 / 0.006），off-peak 恰为一半。
  assert.equal(peak.inputPerM, 0.3);
  assert.equal(peak.effectiveRates.inputPerM, 0.3);
  assert.equal(offPeak.effectiveRates.inputPerM, 0.15);
  assert.equal(offPeak.effectiveRates.outputPerM, 0.6);
  assert.equal(offPeak.effectiveRates.cacheReadPerM, 0.003);
  assert.equal(offPeak.timeMultiplier, OFF_PEAK_MULTIPLIER);

  // 峰价恰为非峰两倍（精确相等）。
  assert.equal(peak.effectiveRates.inputPerM, offPeak.effectiveRates.inputPerM * 2);
  assert.equal(peak.effectiveRates.outputPerM, offPeak.effectiveRates.outputPerM * 2);
  assert.equal(peak.effectiveRates.cacheReadPerM, offPeak.effectiveRates.cacheReadPerM * 2);
  assert.equal(peak.effectiveRates.inputPerM / offPeak.effectiveRates.inputPerM, 2);

  // 同一 token 量下，峰/谷费用比恰为 2。
  const usage = { modelId: "deepseek/deepseek-flash", inputTokens: 100_000, outputTokens: 50_000 };
  const peakCost = computeCost({ ...usage, at: peakAt, options: opts() });
  const offPeakCost = computeCost({ ...usage, at: offPeakAt, options: opts() });
  assert.equal(peakCost.costUsd, offPeakCost.costUsd * 2);
  assert.equal(peakCost.breakdown.input.ratePerM, 0.3);
  assert.equal(offPeakCost.breakdown.input.ratePerM, 0.15);
});

test("深析峰时段窗口 = UTC 01:00-04:00 与 06:00-10:00（北京时间 09:00-12:00 / 14:00-18:00）", () => {
  assert.deepEqual(PEAK_UTC_WINDOWS, [
    [1, 4],
    [6, 10],
  ]);
  const cases: Array<[string, string]> = [
    ["2026-12-10T01:00:00Z", "peak"], // 北京 09:00 峰起
    ["2026-12-10T03:59:00Z", "peak"], // 北京 11:59 峰内
    ["2026-12-10T04:00:00Z", "off-peak"], // 北京 12:00 峰止
    ["2026-12-10T06:00:00Z", "peak"], // 北京 14:00 峰起
    ["2026-12-10T09:59:00Z", "peak"], // 北京 17:59 峰内
    ["2026-12-10T10:00:00Z", "off-peak"], // 北京 18:00 峰止
    ["2026-12-10T12:00:00Z", "off-peak"], // 北京 20:00 非峰
  ];
  for (const [iso, expected] of cases) {
    assert.equal(resolveTimeTier("deepseek/deepseek-flash", new Date(iso)), expected, iso);
  }
  // 非 deepseek 系列不适用时段定价。
  assert.equal(resolveTimeTier("testprov/tiered-model", new Date("2026-12-10T02:00:00Z")), undefined);
});

test("同一次调用里 timeTier 与 tier 同时出现在 breakdown", () => {
  const result = computeCost({
    modelId: "deepseek/deepseek-flash",
    inputTokens: 250_000,
    outputTokens: 1_000,
    cacheReadTokens: 500,
    at: new Date("2026-12-10T02:00:00Z"),
    options: opts(),
  });

  assert.equal(result.timeTier, "peak");
  assert.equal(result.tier.index, 1);
  assert.equal(result.tier.inputTokensAbove, 200_000);
  assert.equal(result.breakdown.tierInputTokensAbove, 200_000);
  assert.equal(result.breakdown.timeMultiplier, 1);
  assert.equal(result.breakdown.input.ratePerM, 0.6); // 分档价 0.6，峰时段不打折
  assert.equal(result.source, "pi-catalog");

  // 峰外同样命中分档，但按 off-peak 折半。
  const offPeak = computeCost({
    modelId: "deepseek/deepseek-flash",
    inputTokens: 250_000,
    outputTokens: 1_000,
    at: new Date("2026-12-10T12:00:00Z"),
    options: opts(),
  });
  assert.equal(offPeak.timeTier, "off-peak");
  assert.equal(offPeak.tier.index, 1);
  assert.equal(offPeak.breakdown.tierInputTokensAbove, 200_000);
  assert.equal(offPeak.breakdown.timeMultiplier, OFF_PEAK_MULTIPLIER);
  assert.equal(offPeak.breakdown.input.ratePerM, 0.3); // 0.6 × 0.5
});

test("source 字段区分 pi-catalog / models-dev / user-override / 兜底", () => {
  // Pi 内置目录优先。
  const fromCatalog = resolvePrice("testprov/tiered-model", opts());
  assert.equal(fromCatalog.source, "pi-catalog");
  assert.equal(fromCatalog.inputPerM, 1);
  assert.equal(fromCatalog.tiers?.length, 2);

  // models.dev 兜底。
  const fromModelsDev = resolvePrice(
    "other/other-model",
    opts({
      catalog: [],
      modelsDev: [
        {
          id: "other/other-model",
          rates: { inputPerM: 3, outputPerM: 6, cacheReadPerM: 0.3, cacheWritePerM: 3 },
        },
      ],
    }),
  );
  assert.equal(fromModelsDev.source, "models-dev");
  assert.equal(fromModelsDev.inputPerM, 3);

  // 用户覆盖优先级最高。
  const fromUser = resolvePrice(
    "testprov/tiered-model",
    opts({
      userPrices: [
        {
          modelId: "testprov/tiered-model",
          rates: { inputPerM: 7, outputPerM: 8, cacheReadPerM: 0.7, cacheWritePerM: 7 },
        },
      ],
    }),
  );
  assert.equal(fromUser.source, "user-override");
  assert.equal(fromUser.inputPerM, 7);

  // 目录与 models.dev 都没有 → 内置兜底表。
  const fallback = resolvePrice("minimax-cn/MiniMax-M3.1-Flash", opts({ catalog: [] }));
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.inputPerM, 0.1494);
  assert.equal(fallback.outputPerM, 0.5976);
  assert.equal(fallback.cacheReadPerM, 0.0149);

  // 兜底表也没有 → 仍标兜底，单价为 0。
  const unknown = resolvePrice("nobody/nothing", opts({ catalog: [] }));
  assert.equal(unknown.source, "fallback");
  assert.equal(unknown.inputPerM, 0);
  assert.equal(unknown.outputPerM, 0);
});

test("价格来源优先 Pi 内置目录文件（models-store.json 形态）", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spendscope-pricing-"));
  try {
    const storePath = path.join(dir, "models-store.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        deepseek: {
          models: [
            {
              id: "deepseek-flash",
              provider: "deepseek",
              contextWindow: 1_000_000,
              cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
            },
          ],
        },
      }),
      "utf-8",
    );

    const price = resolvePrice("deepseek/deepseek-flash", { modelsStorePath: storePath });
    assert.equal(price.source, "pi-catalog");
    assert.equal(price.inputPerM, 0.3);
    assert.equal(price.outputPerM, 1.2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("目录文档解析：兼容 pi-ai provider data 形态与用户覆盖表形态", () => {
  const providerData = parseCatalogDocument({
    "openai-completions": {
      "chat:deepseek-flash": {
        id: "deepseek-flash",
        provider: "deepseek",
        contextWindow: 1_000_000,
        cost: {
          input: 0.3,
          output: 1.2,
          cacheRead: 0.006,
          cacheWrite: 0,
          tiers: [{ inputTokensAbove: 200_000, input: 0.6, output: 2.4, cacheRead: 0.012, cacheWrite: 0 }],
        },
      },
    },
  });
  assert.equal(providerData.length, 1);
  assert.equal(providerData[0].id, "deepseek-flash");
  assert.equal(providerData[0].rates.inputPerM, 0.3);
  assert.equal(providerData[0].tiers?.length, 1);
  assert.equal(providerData[0].tiers?.[0].inputTokensAbove, 200_000);

  const userPrices = parseUserPrices({
    models: {
      "deepseek/deepseek-flash": {
        input: 0.15,
        output: 0.6,
        cacheRead: 0.003,
        cacheWrite: 0,
        source: "user-override",
        updatedAt: "2026-12-10T00:00:00Z",
      },
    },
  });
  assert.equal(userPrices.length, 1);
  assert.equal(userPrices[0].rates.inputPerM, 0.15);
  assert.equal(userPrices[0].source, "user-override");
});

test("纯函数：同一输入输出稳定", () => {
  const at = new Date("2026-12-10T02:00:00Z");
  const input = {
    modelId: "deepseek/deepseek-flash",
    inputTokens: 123_456,
    outputTokens: 7_890,
    cacheReadTokens: 3_210,
    at,
    options: opts(),
  };
  const first = computeCost(input);
  const second = computeCost(input);
  assert.deepEqual(first, second);
  assert.equal(first.costUsd, second.costUsd);
  assert.equal(first.costBasis, "catalog-estimate");
  assert.equal(first.totalFromProvider, false);
  assert.equal(first.currency, "USD");

  const priceA = resolvePrice("testprov/tiered-model", opts({ at }));
  const priceB = resolvePrice("testprov/tiered-model", opts({ at }));
  assert.deepEqual(priceA, priceB);
});
