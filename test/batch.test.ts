/**
 * T-012 Batch 候选建议自检：仅后台 call site、estimate 档、明示「无人等待」、
 * potential / do-not-quote、不进确定节省、限流阈值生效。
 * 运行：node --test test/batch.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BATCH_FINDING_TYPE,
  DEFAULT_BATCH_MIN_OCCURRENCES,
  classifyCallSiteSource,
  detectBatchCandidates,
  describeCallSiteSource,
  isBackgroundCallSite,
  summarizeBatchSavings,
  type BatchCandidateRequest,
} from "../lib/batch.ts";

/** 构造一条请求（金额为目录估算口径）。 */
function request(
  callSite: string,
  timestamp: string,
  overrides: Partial<BatchCandidateRequest> = {},
): BatchCandidateRequest {
  return {
    callSite,
    timestamp,
    provider: "anthropic",
    model: "claude-sonnet-4",
    cost: { input: 0.01, output: 0.02, total: 0.03 },
    ...overrides,
  };
}

/** 同一 call site 的 n 条后台请求。 */
function backgroundRequests(
  callSite: string,
  n: number,
  overrides: Partial<BatchCandidateRequest> = {},
): BatchCandidateRequest[] {
  return Array.from({ length: n }, (_, index) =>
    request(callSite, `2026-12-11T0${index}:00:00.000Z`, overrides),
  );
}

test("① 后台 call site 产出 batch finding（potential + do-not-quote）", () => {
  const findings = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 3),
  );

  assert.equal(findings.length, 1);
  const finding = findings[0];
  assert.equal(finding.type, BATCH_FINDING_TYPE);
  assert.equal(finding.type, "batch-candidate");
  assert.equal(finding.callSite, "subagent:tool:read_file:ab12cd34");
  assert.equal(finding.potential, true);
  assert.equal(finding.doNotQuote, true);
  assert.equal(finding.confidence, "low");
  assert.equal(finding.costBasis, "catalog-estimate");
  assert.equal(finding.occurrenceCount, 3);
  assert.equal(finding.evidence.kind, "batch-candidate");
  assert.equal(finding.evidence.strategy, "batch");
  assert.ok(finding.estimatedSavingUsd > 0, "估算节省额应大于 0");
});

test("①b 显式标注 source: subagent / background 的 call site 也产出 finding", () => {
  const findings = detectBatchCandidates([
    ...backgroundRequests("tool:read_file:aaaaaaaa", 3, { source: "subagent" }),
    ...backgroundRequests("tool:write_file:bbbbbbbb", 3, { source: "background" }),
  ]);

  assert.equal(findings.length, 2);
  assert.deepEqual(
    findings.map((finding) => finding.sourceTag),
    ["subagent", "background"],
  );
});

test("② 前台交互请求不产出任何 batch finding", () => {
  // 归组键带前台标记
  const byMarker = detectBatchCandidates(
    backgroundRequests("interactive:tool:read_file:ab12cd34", 5),
  );
  assert.deepEqual(byMarker, []);

  // 显式标注 interactive
  const byExplicit = detectBatchCandidates(
    backgroundRequests("tool:read_file:ab12cd34", 5, { source: "interactive" }),
  );
  assert.deepEqual(byExplicit, []);

  // 没有任何来源依据（无法判定）→ 兜底按前台处理，不产出
  const unknown = detectBatchCandidates(
    backgroundRequests("skeleton:9f2c1ab4d3e5f607", 5),
  );
  assert.deepEqual(unknown, []);
});

test("③ 档位恒为 estimate 且文案明示「无人等待」", () => {
  const findings = detectBatchCandidates(
    backgroundRequests("background:tool:read_file:ab12cd34", 4),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].tier, "estimate");
  assert.ok(
    findings[0].message.includes("无人等待"),
    `文案应明示「无人等待」，实际：${findings[0].message}`,
  );
  assert.ok(
    findings[0].message.includes("估算"),
    `文案应标明估算，实际：${findings[0].message}`,
  );
  assert.ok(
    findings[0].evidence.assumption.includes("无人等待"),
    "assumption 应写明「无人等待」假设",
  );
});

test("④ summarizeBatchSavings：标 estimate、do-not-quote、不进确定节省", () => {
  const findings = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 3),
  );
  const summary = summarizeBatchSavings(findings);

  assert.equal(summary.tier, "estimate");
  assert.equal(summary.doNotQuote, true);
  assert.equal(summary.includedInConfirmedSavings, false);
  assert.equal(summary.confirmedSavingsUsd, 0);
  assert.equal(summary.candidateCount, 1);
  assert.equal(summary.callSiteCount, 1);
  assert.equal(summary.costBasis, "catalog-estimate");
  assert.equal(summary.currency, "USD");
  assert.ok(summary.potentialSavingsUsd > 0);
  assert.equal(summary.potentialSavingsUsd, findings[0].estimatedSavingUsd);
  assert.ok(
    summary.message.includes("估算"),
    `汇总文案应标明估算，实际：${summary.message}`,
  );
  assert.ok(
    summary.message.includes("无人等待"),
    `汇总文案应明示「无人等待」假设，实际：${summary.message}`,
  );

  // 空输入 → 全 0，且依然标 estimate / 不进确定节省
  const empty = summarizeBatchSavings([]);
  assert.equal(empty.potentialSavingsUsd, 0);
  assert.equal(empty.confirmedSavingsUsd, 0);
  assert.equal(empty.tier, "estimate");
  assert.equal(empty.includedInConfirmedSavings, false);
});

test("⑤ 限流：窗口内出现次数未达阈值不产出", () => {
  const below = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", DEFAULT_BATCH_MIN_OCCURRENCES - 1),
  );
  assert.deepEqual(below, []);

  const atThreshold = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", DEFAULT_BATCH_MIN_OCCURRENCES),
  );
  assert.equal(atThreshold.length, 1);

  // 阈值可注入
  const injected = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 2),
    { minOccurrences: 2 },
  );
  assert.equal(injected.length, 1);
  const stricter = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 2),
    { minOccurrences: 5 },
  );
  assert.deepEqual(stricter, []);
});

test("⑤b 窗口外的请求不计入出现次数", () => {
  const requests = [
    request("subagent:tool:read_file:ab12cd34", "2026-12-10T23:00:00.000Z"),
    request("subagent:tool:read_file:ab12cd34", "2026-12-10T23:10:00.000Z"),
    request("subagent:tool:read_file:ab12cd34", "2026-12-11T01:00:00.000Z"),
  ];
  const findings = detectBatchCandidates(requests, {
    windowStart: "2026-12-11T00:00:00.000Z",
  });
  assert.equal(findings.length, 0, "窗口内只有 1 次，未达阈值");

  const inWindow = detectBatchCandidates(requests);
  assert.equal(inWindow.length, 1);
  assert.equal(inWindow[0].occurrenceCount, 3);
});

test("来源判定可解释：显式来源 > 归组键标记 > 兜底前台", () => {
  assert.equal(
    classifyCallSiteSource({ callSite: "tool:read_file:x", source: "subagent" }),
    "background",
  );
  assert.equal(classifyCallSiteSource("subagent:tool:read_file:x"), "background");
  assert.equal(classifyCallSiteSource("cron:nightly:summarize"), "background");
  assert.equal(classifyCallSiteSource("interactive:tool:read_file:x"), "interactive");
  assert.equal(classifyCallSiteSource("session:tool:read_file:x"), "interactive");
  assert.equal(classifyCallSiteSource("skeleton:deadbeef"), "interactive");

  assert.equal(isBackgroundCallSite("subagent:tool:x"), true);
  assert.equal(isBackgroundCallSite("interactive:tool:x"), false);

  const decision = describeCallSiteSource("subagent:tool:x");
  assert.equal(decision.nature, "background");
  assert.equal(decision.sourceTag, "background");
  assert.ok(decision.basis.length > 0, "判定依据不能为空");
});

test("同一 call site 来源矛盾时兜底前台（不产出）", () => {
  const findings = detectBatchCandidates([
    request("tool:read_file:ab12cd34", "2026-12-11T01:00:00.000Z", { source: "subagent" }),
    request("tool:read_file:ab12cd34", "2026-12-11T02:00:00.000Z", { source: "interactive" }),
    request("tool:read_file:ab12cd34", "2026-12-11T03:00:00.000Z", { source: "subagent" }),
  ]);
  assert.deepEqual(findings, []);
});

test("sourceByCallSite 可按归组键指定后台来源", () => {
  const findings = detectBatchCandidates(backgroundRequests("tool:read_file:ab12cd34", 3), {
    sourceByCallSite: { "tool:read_file:ab12cd34": "background" },
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].sourceTag, "background");
});

test("估算额按受影响金额 × 摊薄比例，不超过请求总额", () => {
  const findings = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 3, {
      cost: { input: 0.1, output: 0.2, total: 0.3 },
    }),
    { savingFactor: 0.5 },
  );
  // 受影响金额 = Σ(input + cacheWrite) = 3 × 0.1 = 0.3；请求总额 = 3 × 0.3 = 0.9
  // 估算额 = min(0.3, 0.9) × 0.5 = 0.15
  assert.equal(findings[0].costImpactUsd, 0.3);
  assert.equal(findings[0].evidence.requestCostUsd, 0.9);
  assert.equal(findings[0].estimatedSavingUsd, 0.15);
  assert.equal(findings[0].savingFactor, 0.5);
});

test("同一 call site 只产出一条 finding（合并为一批的建议）", () => {
  const findings = detectBatchCandidates(
    backgroundRequests("subagent:tool:read_file:ab12cd34", 6),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].occurrenceCount, 6);
  assert.ok(findings[0].id.startsWith("batch-candidate#"));
});
