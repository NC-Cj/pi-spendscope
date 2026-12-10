/**
 * T-007 归因 findings 自检：前缀漂移 / 冷启动 / 模型切换 / TTL / 缓存未启用 / potential 档。
 * 运行：node --test test/attribution.test.ts
 *
 * 覆盖验收点：
 * ① 合成请求序列产出 prefix-drift、cold-start、model-switch 三类 finding；
 * ② 每条 finding 的证据字段齐全（callSite / byteOffset / timestamp / costImpactUsd）；
 * ③ potential 类（批处理/合并请求）标了 doNotQuote=true 且不计入确定节省额；
 * ④ TTL 判定覆盖 5m 与 1h 两档（边界内 / 边界外各一例）；
 * ⑤ 同一输入两次调用结果一致（纯函数确定性）。
 * 附加：多项节省按乘性复合（不相加）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_CACHE_TTL_TABLE,
  analyzeFindings,
  detectPrefixDrift,
  summarizeFindings,
  type AttributionRequest,
  type Finding,
} from "../lib/attribution.ts";
import { analyzePrefix, serializePayloadBytes, stableStringify } from "../lib/prefix.ts";

/** 合成请求 payload：只有 system 里的 run_at 每次不同 → 分叉点落在易变时间戳上。 */
function makePayload(runAt: string): Record<string, unknown> {
  return {
    model: "claude-opus-4",
    system: `You are a careful reviewer.\nrun_at: ${runAt}\n`,
    messages: [{ role: "user", content: "请复核这份报告" }],
  };
}

/** 用 lib/prefix.ts 的真实分析结果填好前缀字段（证明与只读模块接得上）。 */
function withPrefixAnalysis(
  request: AttributionRequest,
  prevPayload: unknown,
  currPayload: unknown,
): AttributionRequest {
  const analysis = analyzePrefix(
    serializePayloadBytes(prevPayload),
    serializePayloadBytes(currPayload),
  );
  const requestBytes = serializePayloadBytes(currPayload).length;
  return {
    ...request,
    prefixBytes: analysis.prefixBytes,
    divergenceOffset: analysis.offset,
    volatile: analysis.volatile,
    divergenceReason: analysis.reason,
    requestBytes,
    stablePrefixBytes: requestBytes,
  };
}

const PAYLOAD_1 = makePayload("2026-12-11T10:00:00.000Z");
const PAYLOAD_2 = makePayload("2026-12-11T10:00:05.000Z");

/** 主合成序列：同一 call site 的 4 次请求（冷启动 → 前缀漂移 → 模型切换 → 批处理机会）。 */
function buildMainSequence(): AttributionRequest[] {
  const r1: AttributionRequest = {
    callSite: "tool:read_file:ab12cd34",
    timestamp: "2026-12-11T10:00:00.000Z",
    provider: "anthropic",
    model: "claude-opus-4",
    cacheEnabled: true,
    cacheSupported: true,
    cost: { input: 0.1, output: 0.05, total: 0.15, totalFromProvider: false },
  };
  const r2 = withPrefixAnalysis(
    {
      callSite: "tool:read_file:ab12cd34",
      timestamp: "2026-12-11T10:00:30.000Z",
      provider: "anthropic",
      model: "claude-opus-4",
      cacheEnabled: true,
      cacheSupported: true,
      cost: { input: 0.2, output: 0.05, cacheWrite: 0.03, total: 0.28 },
    },
    PAYLOAD_1,
    PAYLOAD_2,
  );
  const r3: AttributionRequest = {
    callSite: "tool:read_file:ab12cd34",
    timestamp: "2026-12-11T10:01:00.000Z",
    provider: "anthropic",
    model: "claude-sonnet-4",
    cacheEnabled: true,
    cacheSupported: true,
    cost: { input: 0.15, output: 0.04, total: 0.19 },
  };
  const r4: AttributionRequest = {
    callSite: "tool:read_file:ab12cd34",
    timestamp: "2026-12-11T10:02:00.000Z",
    provider: "anthropic",
    model: "claude-sonnet-4",
    cacheEnabled: true,
    cacheSupported: true,
    cost: { input: 0.4, output: 0.1, total: 0.5 },
    potential: { strategy: "batch", assumption: "后台子代理预取，假设无人等待" },
  };
  return [r1, r2, r3, r4];
}

function byType(findings: readonly Finding[], type: Finding["type"]): Finding[] {
  return findings.filter((finding) => finding.type === type);
}

test("T-007 ① 合成序列产出 prefix-drift / cold-start / model-switch 三类 finding", () => {
  const findings = analyzeFindings({ requests: buildMainSequence() });
  const types = new Set(findings.map((finding) => finding.type));

  assert.ok(types.has("prefix-drift"), "应有 prefix-drift");
  assert.ok(types.has("cold-start"), "应有 cold-start");
  assert.ok(types.has("model-switch"), "应有 model-switch");

  const drift = byType(findings, "prefix-drift")[0];
  assert.ok(drift !== undefined);
  assert.equal(drift.evidence.kind, "prefix-drift");
  assert.equal(drift.evidence.volatileReason, "timestamp");
  assert.equal(drift.evidence.divergenceOffset, drift.byteOffset);
  assert.equal(drift.evidence.prefixBytes, drift.byteOffset);
  assert.ok(drift.evidence.prefixBytes < drift.evidence.stablePrefixBytes);
  assert.equal(drift.confidence, "high");

  const cold = byType(findings, "cold-start")[0];
  assert.ok(cold !== undefined);
  assert.equal(cold.evidence.kind, "cold-start");
  assert.equal(cold.evidence.priorRequestCount, 0);

  const switched = byType(findings, "model-switch")[0];
  assert.ok(switched !== undefined);
  assert.equal(switched.evidence.kind, "model-switch");
  assert.equal(switched.evidence.fromModel, "claude-opus-4");
  assert.equal(switched.evidence.toModel, "claude-sonnet-4");
});

test("T-007 ② 每条 finding 的证据字段齐全（callSite / byteOffset / timestamp / costImpactUsd）", () => {
  const findings = analyzeFindings({ requests: buildMainSequence() });
  assert.ok(findings.length >= 4);

  for (const finding of findings) {
    assert.equal(typeof finding.callSite, "string");
    assert.ok(finding.callSite.length > 0, "callSite 不能为空");
    assert.ok("byteOffset" in finding, "byteOffset 字段必须存在（可为 undefined）");
    assert.equal(typeof finding.timestamp, "string");
    assert.ok(finding.timestamp.length > 0);
    assert.equal(typeof finding.costImpactUsd, "number");
    assert.ok(finding.costImpactUsd >= 0);
    assert.equal(finding.costBasis, "catalog-estimate");
    assert.ok(finding.evidence !== undefined);
    assert.equal(finding.evidence.requestCostUsd >= 0, true);
    assert.equal(finding.doNotQuote, finding.potential);
  }

  const drift = byType(findings, "prefix-drift")[0];
  assert.equal(typeof drift.byteOffset, "number");
  assert.ok((drift.byteOffset as number) > 0, "前缀漂移必须带字节偏移");
  // 金额影响口径：未命中缓存的输入侧成本 = input + cacheWrite。
  assert.equal(drift.costImpactUsd, 0.23);
  assert.equal(byType(findings, "cold-start")[0].costImpactUsd, 0.1);
  assert.equal(byType(findings, "model-switch")[0].costImpactUsd, 0.15);
});

test("T-007 ③ potential 类标 do-not-quote 且不计入确定节省额", () => {
  const withPotential = analyzeFindings({ requests: buildMainSequence() });
  const withoutPotential = analyzeFindings({ requests: buildMainSequence().slice(0, 3) });

  const potential = byType(withPotential, "batch-candidate")[0];
  assert.ok(potential !== undefined, "应有 batch-candidate（potential 类）finding");
  assert.equal(potential.potential, true);
  assert.equal(potential.doNotQuote, true);
  assert.equal(potential.confidence, "low");
  assert.equal(potential.evidence.kind, "batch-candidate");
  assert.equal(potential.evidence.strategy, "batch");

  const summaryWith = summarizeFindings(withPotential);
  const summaryWithout = summarizeFindings(withoutPotential);

  assert.equal(summaryWith.confirmedCount, 3);
  assert.equal(summaryWith.potentialCount, 1);
  assert.equal(summaryWithout.potentialCount, 0);
  // potential 类不进确定节省额。
  assert.equal(summaryWith.confirmedSavingsUsd, summaryWithout.confirmedSavingsUsd);
  assert.equal(summaryWith.confirmedSavingsUsd, 0.48);
  assert.equal(summaryWith.potentialSavingsUsd, 0.4);
  // 确定类不得带 do-not-quote。
  for (const finding of withPotential.filter((item) => !item.potential)) {
    assert.equal(finding.doNotQuote, false);
  }
});

test("T-007 ④ TTL 判定覆盖 5m 与 1h 两档（边界内 / 边界外）", () => {
  const base = {
    callSite: "tool:grep:0011aa22",
    provider: "anthropic",
    model: "claude-opus-4",
    cacheEnabled: true,
    cacheSupported: true,
    cost: { input: 0.05, output: 0.01, total: 0.06 },
  };
  const t0 = "2026-12-11T12:00:00.000Z";

  // 5m 档：边界内（10 秒）与恰好等于 TTL（5 分钟）都不算过期。
  const fiveMinInside = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "5m" },
      { ...base, timestamp: "2026-12-11T12:00:10.000Z", cacheTtlTier: "5m" },
    ],
  });
  assert.equal(byType(fiveMinInside, "idle-over-ttl").length, 0);

  const fiveMinBoundary = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "5m" },
      { ...base, timestamp: "2026-12-11T12:05:00.000Z", cacheTtlTier: "5m" },
    ],
  });
  assert.equal(byType(fiveMinBoundary, "idle-over-ttl").length, 0);

  // 5m 档：超过 TTL 1 毫秒 → 过期。
  const fiveMinOutside = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "5m" },
      { ...base, timestamp: "2026-12-11T12:05:00.001Z", cacheTtlTier: "5m" },
    ],
  });
  const expired5m = byType(fiveMinOutside, "idle-over-ttl")[0];
  assert.ok(expired5m !== undefined, "5m 档超出 TTL 应产出 finding");
  assert.equal(expired5m.evidence.kind, "idle-over-ttl");
  assert.equal(expired5m.evidence.ttlTier, "5m");
  assert.equal(expired5m.evidence.ttlMs, 5 * 60_000);
  assert.equal(expired5m.evidence.idleMs, 5 * 60_000 + 1);

  // 1h 档：10 分钟仍在 TTL 内（同样的间隔在 5m 档会过期）。
  const oneHourInside = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "1h" },
      { ...base, timestamp: "2026-12-11T12:10:00.000Z", cacheTtlTier: "1h" },
    ],
  });
  assert.equal(byType(oneHourInside, "idle-over-ttl").length, 0);

  const oneHourBoundary = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "1h" },
      { ...base, timestamp: "2026-12-11T13:00:00.000Z", cacheTtlTier: "1h" },
    ],
  });
  assert.equal(byType(oneHourBoundary, "idle-over-ttl").length, 0);

  // 1h 档：超过 1 小时 → 过期。
  const oneHourOutside = analyzeFindings({
    requests: [
      { ...base, timestamp: t0, cacheTtlTier: "1h" },
      { ...base, timestamp: "2026-12-11T13:00:00.001Z", cacheTtlTier: "1h" },
    ],
  });
  const expired1h = byType(oneHourOutside, "idle-over-ttl")[0];
  assert.ok(expired1h !== undefined, "1h 档超出 TTL 应产出 finding");
  assert.equal(expired1h.evidence.ttlTier, "1h");
  assert.equal(expired1h.evidence.ttlMs, 60 * 60_000);
});

test("T-007 ④b 缓存未启用：provider 支持缓存但请求声明未启用", () => {
  const request = (
    cacheEnabled: boolean | undefined,
    cacheSupported: boolean | undefined,
  ): AttributionRequest => ({
    callSite: "tool:edit:99xx",
    timestamp: "2026-12-11T14:00:00.000Z",
    provider: "anthropic",
    model: "claude-opus-4",
    cacheEnabled,
    cacheSupported,
    cost: { input: 0.02, output: 0.01, total: 0.03 },
  });

  const disabled = analyzeFindings({ requests: [request(false, true)] });
  const finding = byType(disabled, "cache-disabled")[0];
  assert.ok(finding !== undefined, "未启用缓存应产出 finding");
  assert.equal(finding.evidence.kind, "cache-disabled");
  assert.equal(finding.costImpactUsd, 0.02);
  assert.equal(finding.potential, false);

  const enabled = analyzeFindings({ requests: [request(true, true)] });
  assert.equal(byType(enabled, "cache-disabled").length, 0);

  const unsupported = analyzeFindings({ requests: [request(false, false)] });
  assert.equal(byType(unsupported, "cache-disabled").length, 0);
});

test("T-007 ⑤ 同一输入两次调用结果一致（纯函数确定性）", () => {
  const requests = buildMainSequence();
  const first = analyzeFindings({ requests });
  const second = analyzeFindings({ requests });
  assert.deepEqual(first, second);
  assert.deepEqual(summarizeFindings(first), summarizeFindings(second));
});

test("T-007 附加：多项节省按乘性复合（不相加）", () => {
  const driftRequest = (timestamp: string): AttributionRequest => ({
    callSite: "tool:multi:aaaa",
    timestamp,
    provider: "anthropic",
    model: "claude-opus-4",
    prefixBytes: 10,
    divergenceOffset: 10,
    volatile: true,
    divergenceReason: "timestamp",
    stablePrefixBytes: 100,
    requestBytes: 100,
    savingFactor: 0.5,
    cost: { input: 0.1, output: 0, total: 0.1 },
  });

  const first = detectPrefixDrift(driftRequest("2026-12-11T15:00:00.000Z"), driftRequest("2026-12-11T15:00:01.000Z"));
  const second = detectPrefixDrift(driftRequest("2026-12-11T15:00:02.000Z"), driftRequest("2026-12-11T15:00:03.000Z"));
  assert.ok(first !== null && second !== null);

  const findings = [first, second];
  const summary = summarizeFindings(findings);
  // 相加会得到 0.2；乘性复合：min(0.2, 0.2) × (1 − 0.5 × 0.5) = 0.15。
  assert.equal(summary.confirmedSavingsUsd, 0.15);
  assert.ok(summary.confirmedSavingsUsd < 0.2, "乘性复合结果必须小于简单相加");
});

test("T-007 附加：TTL 表可注入，未知 provider 不臆造 TTL", () => {
  const requests: AttributionRequest[] = [
    {
      callSite: "tool:x:1",
      timestamp: "2026-12-11T16:00:00.000Z",
      provider: "unknown-provider",
      model: "m1",
      cacheEnabled: true,
      cacheSupported: true,
      cost: { input: 0.01, output: 0, total: 0.01 },
    },
    {
      callSite: "tool:x:1",
      timestamp: "2026-12-11T17:00:00.000Z",
      provider: "unknown-provider",
      model: "m1",
      cacheEnabled: true,
      cacheSupported: true,
      cost: { input: 0.01, output: 0, total: 0.01 },
    },
  ];
  assert.equal(byType(analyzeFindings({ requests }), "idle-over-ttl").length, 0);

  const injected = analyzeFindings({
    requests,
    ttlTable: { "unknown-provider": { "5m": 60_000 } },
  });
  const expired = byType(injected, "idle-over-ttl")[0];
  assert.ok(expired !== undefined, "注入 TTL 表后应能判定过期");
  assert.equal(expired.evidence.ttlMs, 60_000);
  assert.equal(expired.evidence.ttlTier, "5m");
  assert.equal(DEFAULT_CACHE_TTL_TABLE.anthropic?.["5m"], 300_000);
  assert.equal(DEFAULT_CACHE_TTL_TABLE.anthropic?.["1h"], 3_600_000);
  assert.equal(DEFAULT_CACHE_TTL_TABLE.openai?.["30m"], 1_800_000);
  assert.equal(DEFAULT_CACHE_TTL_TABLE.openai?.["12h"], 43_200_000);
});

test("T-007 附加：载荷序列化稳定（夹具自检）", () => {
  assert.equal(stableStringify(PAYLOAD_1), stableStringify({ ...PAYLOAD_1 }));
  assert.notEqual(stableStringify(PAYLOAD_1), stableStringify(PAYLOAD_2));
});
