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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_UNORDERED_FIELDS,
  DENY_NETWORK_TRANSPORT,
  cacheStructureFromPayload,
  compareCacheStructure,
  compareRequestEvidence,
  compareStructureSnippets,
  compareToolCalls,
  firstDivergenceOffset,
  verifyL1,
  type CacheStructure,
  type Difference,
  type ToolCall,
} from "../lib/verify.ts";
import { createSpendEvent, type SpendEvent } from "../lib/ledger.ts";
import { resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  VERIFY_COMMAND_DESCRIPTION,
  VERIFY_COMMAND_NAME,
  runVerifyCommand,
} from "../commands/verify.ts";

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

/* ------------------------------------------------------------------ *
 * T-023 `/verify` 命令层（L1 确定性比对输出）
 *
 * 覆盖验收点：
 * ① 存在 id 且一致 → 输出含「结论：一致」；
 * ② 存在 id 且有差异 → 输出含差异类型（missing / value-mismatch）与具体差异字段名；
 * ③ 未知 id → 友好提示（不抛错）；
 * ④ 无参数 → 列出候选 id；
 * ⑤ 外呼 0 次（命令层同样纯本地、不联网）。
 * 附加：证据不足不下断言；full 模式明文片段不外泄。
 * ------------------------------------------------------------------ */

/** hash 模式的归一化骨架片段（结构可见、内容不可见）。 */
const SKELETON_A = JSON.stringify({
  messages: [{ content: [{ text: "<str>", type: "<str>" }], role: "<str>" }],
  tools: [{ function: { name: "<str>" }, type: "<str>" }],
});

/** 比 SKELETON_A 少了 messages[0].role 的骨架。 */
const SKELETON_B = JSON.stringify({
  messages: [{ content: [{ text: "<str>", type: "<str>" }] }],
  tools: [{ function: { name: "<str>" }, type: "<str>" }],
});

/** 造一条捕获事件。 */
function captureEvent(input: {
  messageId: string;
  ts: string;
  requestHash: string;
  snippet: string;
  callSite?: string;
  captureMode?: "off" | "hash" | "full";
  containsPlaintext?: boolean;
}): SpendEvent {
  return createSpendEvent({
    kind: "capture",
    sessionId: "sess-1",
    messageId: input.messageId,
    ts: input.ts,
    provider: "openai",
    model: "gpt-x",
    requestHash: input.requestHash,
    captureMode: input.captureMode ?? "hash",
    prefixSnippet: input.snippet,
    containsPlaintext: input.containsPlaintext ?? false,
    callSite: input.callSite ?? "tool:read_file",
    prefixBytes: 128,
  });
}

/** 建临时账本（只写 os.tmpdir() 下的临时目录，用完清理；绝不写仓库目录）。 */
function withTempLedger(events: readonly SpendEvent[]): {
  cwd: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-spendscope-verify-"));
  const cwd = path.join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const file = resolveLedgerFile({ cwd, env: {} });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf-8",
  );
  return {
    cwd,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("T-023 命令元信息：命令名与描述", () => {
  assert.equal(VERIFY_COMMAND_NAME, "verify");
  assert.ok(VERIFY_COMMAND_DESCRIPTION.includes("L1"));
});

test("T-023 ① 存在 id 且一致 → 输出「结论：一致」", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("结论：一致"), text);
    assert.ok(text.includes("重复劳动判定：是"), text);
    assert.ok(text.includes("外呼：0 次"), text);
    assert.ok(text.includes("目录估算"), text);
  } finally {
    cleanup();
  }
});

test("T-023 ② 存在 id 且有差异 → 输出差异类型与具体差异字段名", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: SKELETON_B,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("结论：不一致"), text);
    // 结构维度的差异类型 + 具体字段名
    assert.ok(text.includes("missing"), text);
    assert.ok(text.includes("messages[0].role"), text);
    // 缓存（请求体指纹）维度的差异类型 + 字段名
    assert.ok(text.includes("value-mismatch"), text);
    assert.ok(text.includes("stablePrefixFingerprint"), text);
    assert.ok(text.includes("重复劳动判定：否"), text);
  } finally {
    cleanup();
  }
});

test("T-023 ③ 未知 id → 友好提示，不抛错", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "sha256:doesnotexist" });
    assert.ok(text.includes("未找到 id=sha256:doesnotexist 的记录"), text);
    assert.ok(text.includes("可验证的候选 id"), text);
    assert.ok(text.includes("cap:1"), text);
  } finally {
    cleanup();
  }
});

test("T-023 ④ 无参数 → 列出候选 id", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: SKELETON_B,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "" });
    assert.ok(text.includes("用法：/verify <id>"), text);
    assert.ok(text.includes("cap:1"), text);
    assert.ok(text.includes("cap:2"), text);
  } finally {
    cleanup();
  }
});

test("T-023 ⑤ 外呼 0 次（命令层不联网、不发起 provider 请求）", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: SKELETON_B,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);

  let fetchCalls = 0;
  let socketConnects = 0;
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
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.equal(fetchCalls, 0);
    assert.equal(socketConnects, 0);
    assert.ok(text.includes("外呼：0 次"), text);
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    cleanup();
  }
});

test("T-023 附加：没有对照记录 → 证据不足，不下断言", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:1" });
    assert.ok(text.includes("无法判定（证据不足，不下断言）"), text);
    assert.ok(!text.includes("结论：一致"), text);
    assert.ok(!text.includes("结论：不一致"), text);
  } finally {
    cleanup();
  }
});

test("T-023 附加：full 模式明文片段不解析、不展示", () => {
  const secret = "SECRET-PLAINTEXT-USER-DATA";
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: `{"user":"${secret}"}`,
      captureMode: "full",
      containsPlaintext: true,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: `{"user":"${secret}-2"}`,
      captureMode: "full",
      containsPlaintext: true,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(!text.includes(secret), text);
    assert.ok(text.includes("未比对"), text);
    assert.ok(text.includes("含明文"), text);
  } finally {
    cleanup();
  }
});

test("T-023 附加：与紧邻前序不同、但同一请求指纹前面出现过 → 仍判定为重复劳动", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: SKELETON_B,
    }),
    captureEvent({
      messageId: "cap:3",
      ts: "2026-12-11T10:10:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:3" });
    assert.ok(text.includes("结论：不一致"), text);
    assert.ok(text.includes("重复劳动判定：是（同一请求指纹在前面已出现 1 次"), text);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * T-028 hash 捕获模式下的请求结构比对
 *
 * 覆盖验收点：
 * ① 两侧片段可完整解析 → 字段级差异（missing / extra / type-mismatch）；
 * ② 片段被截断但两侧文本相同 → 判「一致（依据截断片段，完整结构未验证）」；
 * ③ 片段被截断且两侧不同 → 证据不足（inconclusive）+ 首个分叉字节偏移，**不硬判「不一致」**；
 * ④ requestHash 相同 → 结构维度直接判「一致（同一请求指纹）」；
 * ⑤ requestHash 不同但可比结构一致 → 「结构一致、指纹不同（易变字段差异）」；
 * ⑥ 两侧都没有片段 / 指纹 → 「未比对（无数据）」，与「证据不足」区分。
 * ------------------------------------------------------------------ */

/** hash 模式下的截断片段（200 字节截断 → 不是合法 JSON）。 */
const TRUNCATED_A = '{"messages":[{"role":"<str>","content":[{"text":"<str>"';
const TRUNCATED_B = '{"messages":[{"role":"<num>","content":[{"text":"<str>"';

test("T-028 ① 两侧片段可完整解析 → 字段级差异（missing）", () => {
  const result = compareRequestEvidence(
    { requestHash: "sha256:aaaa1111", snippet: SKELETON_A },
    { requestHash: "sha256:bbbb2222", snippet: SKELETON_B },
  );
  assert.equal(result.verdict, "different");
  assert.equal(result.structure.compared, true);
  assert.equal(result.structure.truncated, false);
  const missing = result.structure.differences.find(
    (difference) =>
      difference.path.endsWith("messages[0].role") && difference.kind === "missing",
  );
  assert.ok(missing, JSON.stringify(result.structure.differences));
});

test("T-028 ① 类型占位符变化 → type-mismatch（而非 value-mismatch）", () => {
  const result = compareStructureSnippets(
    { text: '{"messages":[{"role":"<str>"}]}' },
    { text: '{"messages":[{"role":"<num>"}]}' },
  );
  assert.equal(result.verdict, "different");
  const difference = result.differences.find((item) =>
    item.path.endsWith("messages[0].role"),
  );
  assert.ok(difference, JSON.stringify(result.differences));
  assert.equal(difference.kind, "type-mismatch");
});

test("T-028 ② 片段被截断但两侧文本相同 → 一致（完整结构未验证）", () => {
  const result = compareRequestEvidence(
    { requestHash: "sha256:aaaa1111", snippet: TRUNCATED_A },
    { requestHash: "sha256:bbbb2222", snippet: TRUNCATED_A },
  );
  assert.equal(result.structure.verdict, "equivalent");
  assert.equal(result.structure.truncated, true);
  assert.ok(
    result.evidence.some((line) => line.includes("截断")),
    JSON.stringify(result.evidence),
  );
});

test("T-028 ③ 片段被截断且两侧不同 → 证据不足，不下「不一致」断言", () => {
  const result = compareRequestEvidence(
    { requestHash: "sha256:aaaa1111", snippet: TRUNCATED_A },
    { requestHash: "sha256:bbbb2222", snippet: TRUNCATED_B },
  );
  assert.equal(result.verdict, "inconclusive");
  assert.equal(result.structure.verdict, "inconclusive");
  assert.equal(result.structure.differences.length, 0);
  assert.equal(typeof result.structure.divergenceOffset, "number");
  assert.ok(
    result.evidence.some((line) => line.includes("无法定位字段差异")),
    JSON.stringify(result.evidence),
  );
});

test("T-028 ③ 首个分叉字节偏移：相同 → -1；前缀 → 较短一侧字节数", () => {
  assert.equal(firstDivergenceOffset("abc", "abc"), -1);
  assert.equal(firstDivergenceOffset("abc", "abcd"), 3);
  assert.equal(firstDivergenceOffset("abcd", "abc"), 3);
  assert.equal(firstDivergenceOffset("axc", "ayc"), 1);
});

test("T-028 ④ requestHash 相同 → 结构维度直接判一致", () => {
  const result = compareRequestEvidence(
    { requestHash: "sha256:aaaa1111", snippet: TRUNCATED_A },
    { requestHash: "sha256:aaaa1111", snippet: TRUNCATED_B },
  );
  assert.equal(result.verdict, "equivalent");
  assert.equal(result.fingerprintSame, true);
});

test("T-028 ⑤ 指纹不同但可比结构一致 → 结构一致、指纹不同", () => {
  const result = compareRequestEvidence(
    { requestHash: "sha256:aaaa1111", snippet: SKELETON_A },
    { requestHash: "sha256:bbbb2222", snippet: SKELETON_A },
  );
  assert.equal(result.structure.verdict, "equivalent");
  assert.equal(result.fingerprintComparable, true);
  assert.equal(result.fingerprintSame, false);
  assert.ok(
    result.evidence.some((line) => line.includes("指纹不同，但可比结构一致")),
    JSON.stringify(result.evidence),
  );
});

test("T-028 ⑥ 两侧都没有片段 / 指纹 → 未比对（无数据）", () => {
  const result = compareRequestEvidence({}, {});
  assert.equal(result.structure.compared, false);
  assert.equal(result.verdict, "inconclusive");
  assert.equal(result.fingerprintComparable, false);
});

test("T-028 命令层：截断片段不同 → 输出「证据不足」而非「不一致」", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: TRUNCATED_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: TRUNCATED_B,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("结论：证据不足"), text);
    assert.ok(!text.includes("结论：不一致"), text);
    assert.ok(text.includes("无法定位字段差异"), text);
    assert.ok(text.includes("首个分叉偏移"), text);
  } finally {
    cleanup();
  }
});

test("T-028 命令层：指纹相同 → 「一致（同一请求指纹）」", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: TRUNCATED_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: TRUNCATED_B,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("结论：一致"), text);
    assert.ok(text.includes("一致（同一请求指纹）"), text);
  } finally {
    cleanup();
  }
});

test("T-028 命令层：指纹不同但结构一致 → 「结构一致、指纹不同」", () => {
  const events = [
    captureEvent({
      messageId: "cap:1",
      ts: "2026-12-11T10:00:00.000Z",
      requestHash: "sha256:aaaa1111",
      snippet: SKELETON_A,
    }),
    captureEvent({
      messageId: "cap:2",
      ts: "2026-12-11T10:05:00.000Z",
      requestHash: "sha256:bbbb2222",
      snippet: SKELETON_A,
    }),
  ];
  const { cwd, cleanup } = withTempLedger(events);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("结论：结构一致、指纹不同"), text);
    assert.ok(text.includes("指纹不同，但可比结构一致"), text);
    assert.ok(!text.includes("不一致（"), text);
  } finally {
    cleanup();
  }
});

test("T-028 命令层：没有片段 / 指纹 → 「未比对（无数据）」", () => {
  const bare = (messageId: string, ts: string): SpendEvent =>
    createSpendEvent({
      kind: "capture",
      sessionId: "sess-1",
      messageId,
      ts,
      provider: "openai",
      model: "gpt-x",
      captureMode: "hash",
      callSite: "tool:read_file",
    });
  const { cwd, cleanup } = withTempLedger([
    bare("cap:1", "2026-12-11T10:00:00.000Z"),
    bare("cap:2", "2026-12-11T10:05:00.000Z"),
  ]);
  try {
    const text = runVerifyCommand({ cwd, env: {}, args: "cap:2" });
    assert.ok(text.includes("未比对（无数据）"), text);
    assert.ok(text.includes("证据不足"), text);
  } finally {
    cleanup();
  }
});
