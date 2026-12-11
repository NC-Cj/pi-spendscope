/**
 * call site 归组 v2 + prefix-drift 降噪 自检。
 * 运行：node --test test/callsite-v2.test.ts
 *
 * 覆盖验收点：
 * ① 新归组键以请求体骨架 hash 为主、长度 ≤ 40 字符、工具名只取摘要不拼全清单；
 * ② 不同任务产生不同的键；同一任务的连续（累积式）请求保持同一个键；
 * ③ 累积式追加不再产生 prefix-drift finding；
 * ④ 前缀被改写（分叉点在中间）仍报 drift；稳定前缀显著缩短仍报 drift，
 *    且证据里带下降字节数。
 *
 * 背景：真机 P1 —— 旧实现把每轮请求携带的**全部工具名**排序拼接成归组键，
 * 16 次真实请求塌缩成同一个 call site；同时漂移判定对累积式请求恒成立
 * （「公共前缀 50558 字节 < 稳定前缀 50559 字节」，只差 1 字节的纯噪声）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CallSiteTrackerV2,
  MAX_CALLSITE_V2_LENGTH,
  deriveCallSiteV2,
  deriveCallSiteV2Key,
  isAppendExtension,
  derivePayloadShape,
  toolNamesDigest,
  type TrackedRequestV2,
} from "../lib/callsite-v2.ts";
import {
  MIN_STABLE_PREFIX_DROP_BYTES,
  analyzeFindings,
  detectPrefixDrift,
  type AttributionRequest,
  type Finding,
} from "../lib/attribution.ts";

/** 真机形态的工具集（21 个工具，每轮请求都全量携带）。 */
const TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "bash",
  "grep",
  "glob",
  "ls",
  "web_fetch",
  "agent_browser",
  "agent_browser_action",
  "agent_browser_qa",
  "agent_browser_electron",
  "agent_browser_source",
  "agent_browser_network_source",
  "acp_cache",
  "acp_read_original_image",
  "acp_status",
  "acp_search_context",
  "decompress",
  "compress",
  "contact_supervisor",
];

/** 造一个真机形态的 provider 请求 payload。 */
function piPayload(
  task: string,
  extraMessages: string[] = [],
  options: { model?: string; system?: string } = {},
): Record<string, unknown> {
  return {
    model: options.model ?? "minimax-cn/MiniMax-M3.1-Flash",
    system: options.system ?? "You are pi, a coding agent.\nrun_at: 2026-12-11T10:00:00Z\n",
    tools: TOOL_NAMES.map((name) => ({
      type: "function",
      function: {
        name,
        description: `${name} 的说明`,
        parameters: { type: "object", properties: {} },
      },
    })),
    messages: [
      { role: "user", content: [{ type: "text", text: task }] },
      ...extraMessages.map((text) => ({
        role: "assistant",
        content: [{ type: "text", text }],
      })),
    ],
  };
}

function byType(findings: readonly Finding[], type: Finding["type"]): Finding[] {
  return findings.filter((finding) => finding.type === type);
}

/** 追踪结果 → 归因输入（模拟调用方把 tracker 结果喂给归因层）。 */
function toRequest(
  tracked: TrackedRequestV2,
  timestamp: string,
  extra: Partial<AttributionRequest> = {},
): AttributionRequest {
  return {
    callSite: tracked.callSite,
    timestamp,
    provider: "anthropic",
    model: "claude-opus-4",
    prefixBytes: tracked.prefixBytes,
    divergenceOffset: tracked.divergenceOffset,
    volatile: tracked.divergenceReason !== undefined,
    divergenceReason: tracked.divergenceReason,
    appendOnly: tracked.appendOnly,
    stablePrefixBytes: tracked.prefixBytes,
    cost: { input: 0.1, output: 0.02, total: 0.12, totalFromProvider: false },
    ...extra,
  };
}

test("① 归组键以骨架 hash 为主、长度 ≤ 40、工具名只取摘要不拼全清单", () => {
  const key = deriveCallSiteV2Key({ payload: piPayload("实现 call site v2") });

  assert.ok(key.startsWith("skel:"), `键应以骨架 hash 为主干，实际：${key}`);
  assert.ok(key.length <= MAX_CALLSITE_V2_LENGTH, `键长度必须 ≤ ${MAX_CALLSITE_V2_LENGTH}，实际：${key.length}`);
  assert.ok(!key.includes("+"), "不得把工具名用 + 拼进归组键（旧实现的塌缩根因）");
  // 工具名都含非十六进制字符，因此不可能出现在纯 hex 的键里。
  for (const name of TOOL_NAMES) {
    assert.ok(!key.includes(name), `归组键不得包含工具全名 ${name}，实际：${key}`);
  }
  // 旧做法的键会把这个清单全拼进去（远超 40 字符）。
  const legacy = `tool:${[...TOOL_NAMES].sort().join("+")}`;
  assert.ok(legacy.length > MAX_CALLSITE_V2_LENGTH);
});

test("② 不同任务产生不同的键", () => {
  const first = deriveCallSiteV2Key({ payload: piPayload("实现 call site v2") });
  const second = deriveCallSiteV2Key({ payload: piPayload("排查 /waste 归因塌缩") });

  assert.notEqual(first, second, "不同任务必须归到不同的 call site");
  assert.ok(first.length <= MAX_CALLSITE_V2_LENGTH);
  assert.ok(second.length <= MAX_CALLSITE_V2_LENGTH);
});

test("②b 同一任务的连续（累积式）请求保持同一个键", () => {
  const first = deriveCallSiteV2Key({ payload: piPayload("实现 call site v2") });
  const second = deriveCallSiteV2Key({
    payload: piPayload("实现 call site v2", ["先看现有实现"]),
  });
  const third = deriveCallSiteV2Key({
    payload: piPayload("实现 call site v2", ["先看现有实现", "开始改代码"]),
  });

  assert.equal(first, second, "消息累积不得改变归组键");
  assert.equal(second, third, "消息累积不得改变归组键");
});

test("②c 显式 callSite 优先；超长显式键截断到 40 字符", () => {
  const explicit = deriveCallSiteV2({
    payload: piPayload("实现 call site v2"),
    callSite: "my-explicit-site",
  });
  assert.equal(explicit.source, "explicit");
  assert.equal(explicit.callSite, "my-explicit-site");

  const long = deriveCallSiteV2({
    payload: piPayload("实现 call site v2"),
    callSite: "x".repeat(80),
  });
  assert.equal(long.callSite.length, MAX_CALLSITE_V2_LENGTH);
});

test("②d 无身份信息时降级：工具摘要 → 时间桶（同窗沿用上一键）", () => {
  const now = 1_700_000_000_000;
  const bucket = deriveCallSiteV2({ now, timeWindowMs: 2000 });
  assert.equal(bucket.source, "time");
  assert.ok(bucket.callSite.startsWith("time:"));

  const sameWindow = deriveCallSiteV2({
    now: now + 500,
    previousTs: now,
    previousCallSite: bucket.callSite,
    timeWindowMs: 2000,
  });
  assert.equal(sameWindow.callSite, bucket.callSite, "同窗内应沿用上一归组键（降级也要稳定）");

  const nextWindow = deriveCallSiteV2({
    now: now + 5000,
    previousTs: now,
    previousCallSite: bucket.callSite,
    timeWindowMs: 2000,
  });
  assert.notEqual(nextWindow.callSite, bucket.callSite, "跨窗应换桶");
});

test("②e 工具名摘要只取前 4 位 hex，且与清单顺序无关", () => {
  const digest = toolNamesDigest(TOOL_NAMES);
  assert.equal(digest.length, 4);
  assert.equal(digest, toolNamesDigest([...TOOL_NAMES].reverse()));
});

test("③ 累积式请求不再产生 prefix-drift finding", () => {
  const tracker = new CallSiteTrackerV2();
  const first = tracker.observe({
    payload: piPayload("实现 call site v2"),
    ts: 1_000,
    sessionId: "session-1",
  });
  const second = tracker.observe({
    payload: piPayload("实现 call site v2", ["先看现有实现"]),
    ts: 2_000,
    sessionId: "session-1",
  });
  const third = tracker.observe({
    payload: piPayload("实现 call site v2", ["先看现有实现", "开始改代码"]),
    ts: 3_000,
    sessionId: "session-1",
  });

  // 归组稳定：同一任务的连续请求落到同一个 call site。
  assert.equal(first.callSite, second.callSite);
  assert.equal(second.callSite, third.callSite);
  // 累积式追加不是漂移 → 不给漂移信号。
  assert.equal(second.appendOnly, true);
  assert.equal(second.divergenceReason, undefined);
  assert.equal(third.appendOnly, true);
  assert.equal(third.divergenceReason, undefined);

  const requests = [
    toRequest(first, "2026-12-11T10:00:00.000Z"),
    toRequest(second, "2026-12-11T10:00:01.000Z"),
    toRequest(third, "2026-12-11T10:00:02.000Z"),
  ];
  const findings = analyzeFindings({ requests });
  assert.equal(
    byType(findings, "prefix-drift").length,
    0,
    "累积式请求不应产生 prefix-drift finding",
  );
  // 冷启动照旧（首次出现）。
  assert.equal(byType(findings, "cold-start").length, 1);
});

test("④ 前缀被改写（分叉点在中间）仍报 drift", () => {
  const tracker = new CallSiteTrackerV2();
  const first = tracker.observe({
    payload: piPayload("实现 call site v2", ["先看现有实现"]),
    ts: 1_000,
    sessionId: "session-1",
  });
  // 改写历史里的一条消息（不是追加）→ 分叉点落在请求体中间 → 真漂移。
  const rewritten = tracker.observe({
    payload: piPayload("实现 call site v2", ["先看现有实现（已被改写）"]),
    ts: 2_000,
    sessionId: "session-1",
  });

  assert.equal(first.callSite, rewritten.callSite, "改写历史不改变任务身份键");
  assert.equal(rewritten.appendOnly, false, "改写历史不是追加");
  assert.notEqual(rewritten.divergenceReason, undefined, "改写必须给出漂移信号");

  const prev = toRequest(first, "2026-12-11T10:00:00.000Z", {
    stablePrefixBytes: 2000,
    requestBytes: 2000,
  });
  const curr = toRequest(rewritten, "2026-12-11T10:00:01.000Z", {
    stablePrefixBytes: 2000,
    requestBytes: 2000,
  });
  const drift = detectPrefixDrift(prev, curr);
  assert.ok(drift !== null, "改写必须报 prefix-drift");
  assert.equal(drift.type, "prefix-drift");
  assert.equal(drift.evidence.kind, "prefix-drift");
  assert.equal(drift.evidence.driftKind, "rewrite");
  assert.equal(drift.evidence.divergenceAtEnd, false);
  assert.equal(drift.costBasis, "catalog-estimate");
});

test("④b 稳定前缀显著缩短仍报 drift，证据含下降字节数与比例", () => {
  const prev: AttributionRequest = {
    callSite: "skel:0123456789ab~t7ac1",
    timestamp: "2026-12-11T11:00:00.000Z",
    provider: "anthropic",
    model: "claude-opus-4",
    prefixBytes: 5000,
    stablePrefixBytes: 5000,
    requestBytes: 5000,
    cost: { input: 0.2, output: 0.05, cacheWrite: 0.03, total: 0.28, totalFromProvider: false },
  };
  const curr: AttributionRequest = {
    callSite: "skel:0123456789ab~t7ac1",
    timestamp: "2026-12-11T11:00:05.000Z",
    provider: "anthropic",
    model: "claude-opus-4",
    prefixBytes: 1000,
    stablePrefixBytes: 1000,
    requestBytes: 1000,
    cost: { input: 0.2, output: 0.05, cacheWrite: 0.03, total: 0.28, totalFromProvider: false },
  };

  const drift = detectPrefixDrift(prev, curr);
  assert.ok(drift !== null, "稳定前缀显著缩短必须报 prefix-drift");
  assert.equal(drift.evidence.driftKind, "shortened");
  assert.equal(drift.evidence.stablePrefixDropBytes, 4000);
  assert.ok(
    drift.evidence.stablePrefixDropRatio !== undefined
      && drift.evidence.stablePrefixDropRatio > 0,
    "证据必须带下降比例",
  );
  assert.equal(drift.evidence.previousStablePrefixBytes, 5000);
  assert.equal(drift.evidence.stablePrefixBytes, 1000);
  assert.equal(drift.byteOffset, 1000);
  // 金额影响口径：未命中缓存的输入侧成本 = input + cacheWrite。
  assert.equal(drift.costImpactUsd, 0.23);
  assert.ok(MIN_STABLE_PREFIX_DROP_BYTES > 0);
});

test("④c 稳定前缀只缩短一点点时不报（避免 1 字节噪声回来）", () => {
  const base = {
    callSite: "skel:0123456789ab~t7ac1",
    provider: "anthropic",
    model: "claude-opus-4",
    cost: { input: 0.1, output: 0, total: 0.1, totalFromProvider: false },
  };
  const prev: AttributionRequest = {
    ...base,
    timestamp: "2026-12-11T11:10:00.000Z",
    prefixBytes: 50559,
    stablePrefixBytes: 50559,
    requestBytes: 50559,
  };
  const curr: AttributionRequest = {
    ...base,
    timestamp: "2026-12-11T11:10:01.000Z",
    prefixBytes: 50558,
    stablePrefixBytes: 50558,
    requestBytes: 50558,
  };

  assert.equal(
    detectPrefixDrift(prev, curr),
    null,
    "只差 1 字节的前缀变化是噪声，不该再报漂移",
  );
});

test("④d system 头被改写 → 骨架变了 → 归到新的 call site（冷启动而非同组漂移）", () => {
  // 归组键含 system 头摘要（请求体骨架的一部分），因此 system 头变化意味着
  // 请求上下文变了，应当开一个新组，而不是留在旧组里报漂移。
  const before = deriveCallSiteV2Key({ payload: piPayload("实现 call site v2") });
  const after = deriveCallSiteV2Key({
    payload: piPayload("实现 call site v2", [], { system: "You are pi, a coding agent (rewritten).\n" }),
  });
  assert.notEqual(before, after, "system 头改写后应开新 call site");
  assert.ok(after.length <= MAX_CALLSITE_V2_LENGTH);
});

test("⑤ 旧调用方（没有「追加 vs 改写」信息）行为不变：仍按易变内容报漂移", () => {
  const request = (timestamp: string): AttributionRequest => ({
    callSite: "tool:read_file:ab12cd34",
    timestamp,
    provider: "anthropic",
    model: "claude-opus-4",
    prefixBytes: 10,
    divergenceOffset: 10,
    volatile: true,
    divergenceReason: "timestamp",
    stablePrefixBytes: 100,
    requestBytes: 100,
    cost: { input: 0.1, output: 0, total: 0.1, totalFromProvider: false },
  });

  const drift = detectPrefixDrift(request("2026-12-11T15:00:00.000Z"), request("2026-12-11T15:00:01.000Z"));
  assert.ok(drift !== null, "旧口径仍要报漂移");
  assert.equal(drift.evidence.driftKind, "volatile");
  assert.equal(drift.evidence.volatileReason, "timestamp");
  assert.equal(drift.confidence, "high");
});

test("⑥ 请求体形状：头部一致且消息序列为前缀 → 判定为追加", () => {
  const base = piPayload("实现 call site v2");
  const grown = piPayload("实现 call site v2", ["先看现有实现"]);
  const changed = piPayload("实现 call site v2", [], { system: "完全不同的 system 头\n" });

  assert.equal(
    isAppendExtension(derivePayloadShape(base), derivePayloadShape(grown)),
    true,
  );
  assert.equal(
    isAppendExtension(derivePayloadShape(base), derivePayloadShape(changed)),
    false,
    "头部被改写不算追加",
  );
});

test("⑥b 同一输入两次推导结果一致（纯函数确定性）", () => {
  const payload = piPayload("实现 call site v2", ["先看现有实现"]);
  assert.deepEqual(deriveCallSiteV2({ payload }), deriveCallSiteV2({ payload }));
});
