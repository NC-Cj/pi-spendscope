/**
 * T-013 L1 确定性验证自检：工具调用参数逐项比对 + 缓存结构比对 + 「零外呼」断言。
 * 运行：node --test test/verify.test.ts
 *
 * 覆盖验收点：
 * ① 工具调用参数完全一致 → equivalent；
 * ② 键顺序不同但内容一致 → 仍 equivalent（顺序无关）；显式无序集合字段（tools）顺序无关；
 * ③ 缺字段 / 多字段 / 类型不同 / 值不同 → 分别报 missing / extra / type-mismatch / value-mismatch；
 * ④ 缓存结构等价 → 识别为等价缓存命中；缓存结构不同 → 不等价并给差异；
 * ⑤ 假端点外呼次数为 0（验证过程不联网、不发起真实 provider 请求）。
 * 附加：verifyL1 汇总（equivalent / different / inconclusive）、redundant 判定、纯函数确定性。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import {
  DEFAULT_UNORDERED_FIELDS,
  DENY_NETWORK_TRANSPORT,
  cacheStructureFromPayload,
  compareCacheStructure,
  compareToolCalls,
  verifyL1,
  type CacheStructure,
  type Difference,
  type ToolCall,
} from "../lib/verify.ts";

/** 按 path 取出差异，便于断言。 */
function diffAt(differences: readonly Difference[], path: string): Difference | undefined {
  return differences.find((difference) => difference.path === path);
}

/* ------------------------------------------------------------------ *
 * ① / ② 工具调用参数逐项比对
 * ------------------------------------------------------------------ */

test("① 工具调用参数完全一致 → equivalent", () => {
  const a: ToolCall = {
    name: "read_file",
    arguments: { path: "docs/04-设计方案.md", encoding: "utf-8", range: [1, 120] },
  };
  const b: ToolCall = {
    name: "read_file",
    arguments: { path: "docs/04-设计方案.md", encoding: "utf-8", range: [1, 120] },
  };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, true);
  assert.deepEqual(result.differences, []);
  assert.equal(result.comparedCalls, 1);
});

test("② 键顺序不同但内容一致 → 仍 equivalent（对象键序无关）", () => {
  const a: ToolCall = {
    name: "edit_file",
    arguments: {
      path: "src/a.ts",
      edits: [{ start: 1, end: 5, text: "x" }],
      options: { dryRun: false, verbose: true },
    },
  };
  const b: ToolCall = {
    name: "edit_file",
    arguments: {
      options: { verbose: true, dryRun: false },
      edits: [{ end: 5, text: "x", start: 1 }],
      path: "src/a.ts",
    },
  };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, true, JSON.stringify(result.differences));
  assert.deepEqual(result.differences, []);
});

test("② 无序集合字段（tools / allowedTools）按集合比较：顺序无关", () => {
  const a: ToolCall = {
    name: "run",
    arguments: { tools: ["read_file", "edit_file", "bash"], allowedTools: ["bash"] },
  };
  const b: ToolCall = {
    name: "run",
    arguments: { allowedTools: ["bash"], tools: ["bash", "edit_file", "read_file"] },
  };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, true, JSON.stringify(result.differences));
  assert.deepEqual(result.differences, []);
});

test("② 默认数组顺序敏感：steps 顺序不同 → value-mismatch", () => {
  const a: ToolCall = { name: "run", arguments: { steps: ["one", "two"] } };
  const b: ToolCall = { name: "run", arguments: { steps: ["two", "one"] } };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[0].arguments.steps[0]");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "value-mismatch");
  assert.deepEqual(difference.expected, "one");
  assert.deepEqual(difference.actual, "two");
});

test("② 无序集合字段可配置（options.unorderedFields）", () => {
  const a: ToolCall = { name: "run", arguments: { picks: ["x", "y"] } };
  const b: ToolCall = { name: "run", arguments: { picks: ["y", "x"] } };
  assert.equal(compareToolCalls(a, b).equivalent, false);
  assert.equal(
    compareToolCalls(a, b, { unorderedFields: ["picks"] }).equivalent,
    true,
  );
  assert.ok(DEFAULT_UNORDERED_FIELDS.includes("tools"));
});

/* ------------------------------------------------------------------ *
 * ③ 缺字段 / 多字段 / 类型不同 / 值不同
 * ------------------------------------------------------------------ */

test("③ 缺字段 → missing（expected 有、actual 无）", () => {
  const a: ToolCall = { name: "read_file", arguments: { path: "a.ts", limit: 10 } };
  const b: ToolCall = { name: "read_file", arguments: { path: "a.ts" } };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[0].arguments.limit");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "missing");
  assert.equal(difference.expected, 10);
});

test("③ 多字段 → extra（actual 有、expected 无）", () => {
  const a: ToolCall = { name: "read_file", arguments: { path: "a.ts" } };
  const b: ToolCall = { name: "read_file", arguments: { path: "a.ts", limit: 10 } };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[0].arguments.limit");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "extra");
  assert.equal(difference.actual, 10);
});

test("③ 类型不同 → type-mismatch（5 vs \"5\"、对象 vs 数组）", () => {
  const a: ToolCall = { name: "x", arguments: { limit: 5, opts: { a: 1 } } };
  const b: ToolCall = { name: "x", arguments: { limit: "5", opts: [1] } };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, false);
  const limitDiff = diffAt(result.differences, "toolCalls[0].arguments.limit");
  assert.ok(limitDiff, JSON.stringify(result.differences));
  assert.equal(limitDiff.kind, "type-mismatch");
  assert.equal(limitDiff.expected, 5);
  assert.equal(limitDiff.actual, "5");
  const optsDiff = diffAt(result.differences, "toolCalls[0].arguments.opts");
  assert.ok(optsDiff, JSON.stringify(result.differences));
  assert.equal(optsDiff.kind, "type-mismatch");
});

test("③ 值不同 → value-mismatch（同名同型不同值）", () => {
  const a: ToolCall = { name: "x", arguments: { path: "a.ts" } };
  const b: ToolCall = { name: "x", arguments: { path: "b.ts" } };
  const result = compareToolCalls(a, b);
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[0].arguments.path");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "value-mismatch");
});

test("③ 工具名不同 → value-mismatch（path 落在 name 上）", () => {
  const result = compareToolCalls(
    { name: "read_file", arguments: {} },
    { name: "edit_file", arguments: {} },
  );
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[0].name");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "value-mismatch");
});

test("③ 调用列表长度不同 → 多出/缺省的调用分别记 extra / missing", () => {
  const result = compareToolCalls(
    [{ name: "a", arguments: {} }, { name: "b", arguments: {} }],
    [{ name: "a", arguments: {} }],
  );
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "toolCalls[1]");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "missing");
});

/* ------------------------------------------------------------------ *
 * ④ 缓存结构比对
 * ------------------------------------------------------------------ */

const CACHE_A: CacheStructure = {
  stablePrefixFingerprint: "sha256:aaa",
  systemFingerprint: "sha256:sys",
  toolsFingerprint: "sha256:tools",
  breakpoints: [1024, 4096],
  hitSegments: 2,
  cachedPrefixBytes: 4096,
};

test("④ 缓存结构等价 → 等价缓存命中（cacheHitEquivalent = true）", () => {
  const result = compareCacheStructure(CACHE_A, { ...CACHE_A });
  assert.equal(result.equivalent, true);
  assert.equal(result.cacheHitEquivalent, true);
  assert.deepEqual(result.differences, []);
  assert.ok(result.comparedFields.includes("stablePrefixFingerprint"));
  assert.ok(result.comparedFields.includes("breakpoints"));
});

test("④ 缓存断点按集合比较：顺序不同仍等价", () => {
  const result = compareCacheStructure(
    { breakpoints: [1024, 4096], hitSegments: 2 },
    { breakpoints: [4096, 1024], hitSegments: 2 },
  );
  assert.equal(result.equivalent, true);
  assert.equal(result.cacheHitEquivalent, true);
});

test("④ 缓存结构不同 → 不等价并给差异（指纹 / 断点 / 命中段数）", () => {
  const result = compareCacheStructure(CACHE_A, {
    ...CACHE_A,
    stablePrefixFingerprint: "sha256:bbb",
    breakpoints: [1024],
    hitSegments: 1,
  });
  assert.equal(result.equivalent, false);
  assert.equal(result.cacheHitEquivalent, false);
  const fingerprintDiff = diffAt(result.differences, "stablePrefixFingerprint");
  assert.ok(fingerprintDiff, JSON.stringify(result.differences));
  assert.equal(fingerprintDiff.kind, "value-mismatch");
  const breakpointDiff = diffAt(result.differences, "breakpoints");
  assert.ok(breakpointDiff, JSON.stringify(result.differences));
  assert.equal(breakpointDiff.kind, "value-mismatch");
  const segmentsDiff = diffAt(result.differences, "hitSegments");
  assert.ok(segmentsDiff, JSON.stringify(result.differences));
  assert.equal(segmentsDiff.kind, "value-mismatch");
});

test("④ 缓存结构字段只在一侧存在 → missing / extra", () => {
  const result = compareCacheStructure({ hitSegments: 1 }, { hitSegments: 1, cachedPrefixBytes: 10 });
  assert.equal(result.equivalent, false);
  const difference = diffAt(result.differences, "cachedPrefixBytes");
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "extra");
});

test("④ 从 payload 推导缓存结构：只差易变内容 → 同一稳定前缀指纹", () => {
  const first = cacheStructureFromPayload({
    system: [{ type: "text", text: "you are a reviewer" }],
    tools: [{ name: "read_file" }],
    run_at: "2026-12-11T10:00:00.000Z",
  });
  const second = cacheStructureFromPayload({
    system: [{ type: "text", text: "you are a reviewer" }],
    tools: [{ name: "read_file" }],
    run_at: "2026-12-11T10:00:05.000Z",
  });
  assert.equal(first.stablePrefixFingerprint, second.stablePrefixFingerprint);
  const comparison = compareCacheStructure(first, second);
  assert.equal(comparison.equivalent, true);
  assert.equal(comparison.cacheHitEquivalent, true);
});

/* ------------------------------------------------------------------ *
 * ⑤ 不发起真实 provider 请求（假端点计数 = 0）
 * ------------------------------------------------------------------ */

test("⑤ 验证过程不发起外呼：假端点计数为 0，且无 fetch / socket 痕迹", () => {
  let transportCalls = 0;
  let fetchCalls = 0;
  let socketConnects = 0;

  const fakeTransport = {
    send(): unknown {
      transportCalls += 1;
      return { ok: true };
    },
  };

  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetchCalls += 1;
    throw new Error("测试期间禁止任何网络请求");
  }) as unknown as typeof globalThis.fetch;
  net.Socket.prototype.connect = function patchedConnect(
    this: net.Socket,
    ...args: unknown[]
  ) {
    socketConnects += 1;
    return (originalConnect as (...inner: unknown[]) => unknown).apply(this, args);
  };

  try {
    const result = verifyL1({
      before: {
        label: "call#1",
        toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
        cache: CACHE_A,
      },
      after: {
        label: "call#2",
        toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
        cache: { ...CACHE_A },
      },
      amountImpactUsd: 0.0123,
      transport: fakeTransport,
    });

    assert.equal(result.verdict, "equivalent");
    assert.equal(result.redundant, true);
    assert.equal(result.cacheHitEquivalent, true);
    assert.equal(result.toolParamsEquivalent, true);
    assert.equal(result.cacheStructureEquivalent, true);
    assert.equal(result.amountImpactUsd, 0.0123);
    assert.equal(result.costBasis, "catalog-estimate");

    // 零外呼：传输钩子、fetch、socket 三条路径都没有被触发。
    assert.equal(transportCalls, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(socketConnects, 0);
    assert.deepEqual(result.network, {
      attempted: false,
      externalCalls: 0,
      transportProvided: true,
    });
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
  }
});

test("⑤ 默认传输钩子一旦被调用即抛错（防止误用 L1 联网）", () => {
  assert.throws(() => DENY_NETWORK_TRANSPORT.send({}), /不允许发起 provider 请求/);
});

/* ------------------------------------------------------------------ *
 * verifyL1 汇总
 * ------------------------------------------------------------------ */

test("verifyL1：工具参数 + 缓存结构都等价 → equivalent 且判定为重复劳动", () => {
  const result = verifyL1({
    before: {
      toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
      cache: CACHE_A,
    },
    after: {
      toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
      cache: { ...CACHE_A },
    },
    amountImpactUsd: 0.02,
  });
  assert.equal(result.verdict, "equivalent");
  assert.equal(result.redundant, true);
  assert.equal(result.cacheHitEquivalent, true);
  assert.deepEqual(result.differences, []);
  assert.ok(result.evidence.some((line) => line.includes("等价缓存命中")));
});

test("verifyL1：任一维度不等价 → different 且列出差异", () => {
  const result = verifyL1({
    before: {
      toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
      cache: CACHE_A,
    },
    after: {
      toolCalls: [{ name: "read_file", arguments: { path: "b.ts" } }],
      cache: { ...CACHE_A, stablePrefixFingerprint: "sha256:bbb" },
    },
  });
  assert.equal(result.verdict, "different");
  assert.equal(result.redundant, false);
  assert.equal(result.toolParamsEquivalent, false);
  assert.equal(result.cacheStructureEquivalent, false);
  assert.equal(result.cacheHitEquivalent, false);
  assert.ok(result.toolDifferences.length >= 1);
  assert.ok(result.cacheDifferences.length >= 1);
});

test("verifyL1：两侧都无可比对数据 → inconclusive（证据不足，不下断言）", () => {
  const result = verifyL1({ before: {}, after: {} });
  assert.equal(result.verdict, "inconclusive");
  assert.equal(result.toolParamsEquivalent, undefined);
  assert.equal(result.cacheStructureEquivalent, undefined);
  assert.equal(result.redundant, false);
  assert.equal(result.cacheHitEquivalent, false);
});

test("verifyL1：纯函数确定性 —— 同样输入两次结果完全一致", () => {
  const input = {
    before: {
      toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
      cache: CACHE_A,
    },
    after: {
      toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }],
      cache: { ...CACHE_A },
    },
    amountImpactUsd: 0.01,
  };
  assert.deepEqual(verifyL1(input), verifyL1(input));
});
