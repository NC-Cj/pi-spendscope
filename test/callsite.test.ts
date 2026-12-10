/**
 * T-006 call site 归组与公共前缀 / 分叉偏移自检。
 * 运行：node --test test/callsite.test.ts
 *
 * 覆盖验收点：
 * ① 同 call site 相邻两请求 → prefixBytes 恰等于实际公共前缀长度（字节语义，期望值独立算出）；
 * ② 分叉点定位到首个差异字节，并能指出落在时间戳；
 * ③ 归组键稳定（同一 call site 连续请求归到一组，不同 call site 分开）；
 * ④ full 才允许存片段，hash 模式事件不含原文；
 * ⑤ 非 ASCII 内容下 prefixBytes 按 UTF-8 字节计算（不是 JS 字符数）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  analyzePrefix,
  allowsSnippet,
  classifyVolatile,
  findDivergence,
  longestCommonPrefixBytes,
  serializePayloadBytes,
} from "../lib/prefix.ts";
import {
  CallSiteTracker,
  deriveCallSite,
  deriveCallSiteFromSkeleton,
  groupByCallSite,
} from "../lib/callsite.ts";
import { buildCaptureEvent } from "../lib/collector.ts";
import { appendSpendEvent, readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";

/** 测试用请求明文（断言账本里不能出现它）。 */
const PROMPT = "请把这份季度财报压缩成 300 字，并标出所有风险点";
const SECRET_FRAGMENT = "季度财报";

/**
 * 独立的公共前缀字节数实现（测试自用，不依赖被测函数）。
 * 逐字节比较，语义与 lib/prefix.ts 的实现相同但代码路径独立。
 */
function expectedCommonPrefixBytes(a: string, b: string): number {
  const left = Buffer.from(a, "utf-8");
  const right = Buffer.from(b, "utf-8");
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

/** 临时目录 + 清理。 */
function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "spendscope-t006-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 同一工具调用（同一 call site）的两条请求内容。 */
function payloadWith(text: string): Record<string, unknown> {
  return {
    model: "claude-opus-5",
    messages: [{ role: "user", content: text }],
    temperature: 0.2,
  };
}

test("① 同 call site 相邻两请求 → prefixBytes 等于实际公共前缀字节长度", () => {
  const first = payloadWith("你好，世界");
  const second = payloadWith("你好，再见");

  const tracker = new CallSiteTracker();
  const toolCall = { name: "read_file", id: "call_abc12345" };
  const trackedFirst = tracker.observe({ payload: first, toolCall, ts: 1_000 });
  const trackedSecond = tracker.observe({ payload: second, toolCall, ts: 1_100 });

  // 两次请求归到同一 call site。
  assert.equal(trackedFirst.callSite, trackedSecond.callSite);

  // 期望值独立算出：序列化后两条请求的公共前缀（这里用字节长度直接算）。
  const serializedFirst = serializePayloadBytes(first).toString("utf-8");
  const serializedSecond = serializePayloadBytes(second).toString("utf-8");
  const expected = expectedCommonPrefixBytes(serializedFirst, serializedSecond);
  assert.equal(trackedSecond.prefixBytes, expected);
  assert.equal(trackedSecond.prefixBytes, trackedSecond.divergenceOffset);

  // 公共前缀确实落在内容里（而不是空串或全长）。
  assert.ok(expected > 0);
  assert.ok(expected < serializedFirst.length);
});

test("① 公共前缀长度按 UTF-8 字节计算（非 ASCII 内容）", () => {
  // 公共部分含 3 个中文（每个 3 字节）。
  const shared = '{"messages":[{"content":"你好，';
  const left = `${shared}世界"}],"model":"m"}`;
  const right = `${shared}再见"}],"model":"m"}`;

  const expectedBytes = Buffer.byteLength(shared, "utf-8");
  assert.equal(longestCommonPrefixBytes(left, right), expectedBytes);
  // 字符数与字节数不同 → 证明不是按 JS 字符计数。
  assert.notEqual(shared.length, expectedBytes);
  assert.equal(expectedCommonPrefixBytes(left, right), expectedBytes);
});

test("② 分叉点定位到首个差异字节，并指出落在时间戳", () => {
  const prev = '{"ts":"2026-12-10T10:00:00","x":1}';
  const curr = '{"ts":"2026-12-10T10:00:07","x":1}';
  const shared = '{"ts":"2026-12-10T10:00:0';

  const divergence = findDivergence(Buffer.from(prev, "utf-8"), Buffer.from(curr, "utf-8"));
  assert.equal(divergence.prefixBytes, Buffer.byteLength(shared, "utf-8"));
  assert.equal(divergence.offset, divergence.prefixBytes);
  assert.equal(divergence.prevByte, "0".charCodeAt(0));
  assert.equal(divergence.currByte, "7".charCodeAt(0));
  assert.equal(divergence.identical, false);

  const analysis = analyzePrefix(Buffer.from(prev, "utf-8"), Buffer.from(curr, "utf-8"));
  assert.equal(analysis.offset, divergence.offset);
  assert.equal(analysis.volatile, true);
  assert.equal(analysis.reason, "timestamp");
});

test("② 一侧是前缀时也能给出正确的分叉偏移", () => {
  const shorter = "abc";
  const longer = "abcdef";
  const divergence = findDivergence(Buffer.from(shorter, "utf-8"), Buffer.from(longer, "utf-8"));
  assert.equal(divergence.prefixBytes, 3);
  assert.equal(divergence.offset, 3);
  assert.equal(divergence.prevByte, undefined);
  assert.equal(divergence.currByte, "d".charCodeAt(0));

  const same = findDivergence(Buffer.from(shorter, "utf-8"), Buffer.from(shorter, "utf-8"));
  assert.equal(same.prefixBytes, 3);
  assert.equal(same.identical, true);
});

test("② 易变内容分类：时间戳 / uuid / 绝对路径 / 自增 id", () => {
  assert.equal(classifyVolatile("2026-12-10T10:00:00").reason, "timestamp");
  assert.equal(classifyVolatile("2026-12-10").reason, "timestamp");
  assert.equal(
    classifyVolatile("11111111-2222-3333-4444-555555555555").reason,
    "uuid",
  );
  assert.equal(classifyVolatile("C:\\Users\\me\\notes.txt").reason, "absolute-path");
  assert.equal(classifyVolatile("/home/user/notes.txt").reason, "absolute-path");
  assert.equal(classifyVolatile("task_id=42").reason, "autoincrement");
  assert.equal(classifyVolatile("普通内容没有任何易变形态").volatile, false);
  assert.equal(classifyVolatile("").volatile, false);
});

test("③ 归组键稳定：同一 call site 连续请求归到一组，不同 call site 分开", () => {
  const readCall = { name: "read_file", id: "call_abc12345" };
  const writeCall = { name: "write_file", id: "call_zzz98765" };

  // 同一工具调用 → 同一个键（哪怕请求内容不同）。
  const keyA = deriveCallSite({ payload: payloadWith("A"), toolCall: readCall });
  const keyB = deriveCallSite({ payload: payloadWith("B"), toolCall: readCall });
  assert.equal(keyA, keyB);
  assert.equal(keyA, "tool:read_file:call_abc");

  // 不同工具调用 → 不同键。
  const keyC = deriveCallSite({ payload: payloadWith("A"), toolCall: writeCall });
  assert.notEqual(keyA, keyC);

  // 显式传入的归组键优先。
  assert.equal(deriveCallSite({ payload: payloadWith("A"), toolCall: readCall, callSite: "explicit" }), "explicit");

  // 相邻且同键才归到同一组；键变化即开新组。
  const groups = groupByCallSite([
    { callSite: keyA, id: 1 },
    { callSite: keyA, id: 2 },
    { callSite: keyC, id: 3 },
    { callSite: keyA, id: 4 },
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((group) => group.callSite), [keyA, keyC, keyA]);
  assert.deepEqual(groups[0].requests.map((request) => request.id), [1, 2]);
  assert.deepEqual(groups[1].requests.map((request) => request.id), [3]);
  assert.deepEqual(groups[2].requests.map((request) => request.id), [4]);
});

test("③ 无工具信息时按请求体首 N 字节的稳定骨架 hash 归组", () => {
  const first = { a: "x".repeat(600), b: 1 };
  const second = { a: "x".repeat(600), b: 2 };
  // 差异在首 512 字节之外 → 同一个骨架键。
  assert.equal(deriveCallSiteFromSkeleton(first), deriveCallSiteFromSkeleton(second));
  assert.equal(deriveCallSite({ payload: first }), deriveCallSite({ payload: second }));
  // 差异落在首 N 字节内 → 不同键。
  assert.notEqual(deriveCallSiteFromSkeleton({ a: "x", b: 1 }), deriveCallSiteFromSkeleton({ a: "y", b: 1 }));
});

test("③ 没有 payload 时退化为时间聚类：窗口内沿用上一归组键", () => {
  const now = 1_700_000_000_000;
  const clustered = deriveCallSite({ now, previousTs: now - 500, previousCallSite: "tool:read_file:x" });
  assert.equal(clustered, "tool:read_file:x");
  // 超出窗口 → 换一个新的时间桶键。
  const outside = deriveCallSite({ now, previousTs: now - 60_000, previousCallSite: "tool:read_file:x" });
  assert.notEqual(outside, "tool:read_file:x");
  assert.match(outside, /^time:/);
});

test("③ 不同会话之间不共享前缀状态", () => {
  const tracker = new CallSiteTracker();
  const toolCall = { name: "read_file", id: "call_abc12345" };
  tracker.observe({ payload: payloadWith("A"), toolCall, sessionId: "sess-1", ts: 1_000 });
  // sess-2 的首次请求 → 没有上一请求可比。
  const other = tracker.observe({
    payload: payloadWith("B"),
    toolCall,
    sessionId: "sess-2",
    ts: 1_100,
  });
  assert.equal(other.prefixBytes, undefined);
  assert.equal(other.callSite, "tool:read_file:call_abc");
});

test("④ 只有 full 模式才允许存片段；hash 模式事件不含原文", () => {
  assert.equal(allowsSnippet("off"), false);
  assert.equal(allowsSnippet("hash"), false);
  assert.equal(allowsSnippet("full"), true);

  const tracker = new CallSiteTracker();
  const toolCall = { name: "read_file", id: "call_abc12345" };
  tracker.observe({ payload: payloadWith(PROMPT), toolCall, ts: 1_000 });
  const tracked = tracker.observe({ payload: payloadWith(`${PROMPT} 追加`), toolCall, ts: 1_100 });

  const hashEvent = buildCaptureEvent({
    payload: payloadWith(`${PROMPT} 追加`),
    mode: "hash",
    sessionId: "sess-1",
    messageId: "cap-1",
    callSite: tracked.callSite,
    prefixBytes: tracked.prefixBytes,
    divergenceOffset: tracked.divergenceOffset,
    divergenceReason: tracked.divergenceReason,
  });
  assert.ok(hashEvent);
  assert.equal(hashEvent.captureMode, "hash");
  assert.equal(hashEvent.containsPlaintext, false);

  const serialized = JSON.stringify(hashEvent);
  assert.ok(!serialized.includes(PROMPT), "hash 模式的事件里出现了请求明文");
  assert.ok(!serialized.includes(SECRET_FRAGMENT), "hash 模式的事件里出现了请求明文片段");

  // 归组与分叉信息照常落库。
  assert.equal(hashEvent.callSite, tracked.callSite);
  assert.equal(hashEvent.prefixBytes, tracked.prefixBytes);
  assert.equal(hashEvent.divergenceOffset, tracked.divergenceOffset);

  const fullEvent = buildCaptureEvent({
    payload: payloadWith(PROMPT),
    mode: "full",
    sessionId: "sess-1",
    messageId: "cap-2",
    callSite: tracked.callSite,
  });
  assert.ok(fullEvent);
  assert.equal(fullEvent.containsPlaintext, true);
  assert.ok(fullEvent.prefixSnippet?.includes(SECRET_FRAGMENT), "full 模式应保留内容片段");
});

test("④ 归组键与分叉偏移能落进账本并读回", () => {
  const tracker = new CallSiteTracker();
  const toolCall = { name: "read_file", id: "call_abc12345" };
  tracker.observe({ payload: payloadWith(PROMPT), toolCall, ts: 1_000 });
  const tracked = tracker.observe({ payload: payloadWith(`${PROMPT} 追加`), toolCall, ts: 1_100 });

  const event = buildCaptureEvent({
    payload: payloadWith(`${PROMPT} 追加`),
    mode: "hash",
    sessionId: "sess-1",
    messageId: "cap-1",
    callSite: tracked.callSite,
    prefixBytes: tracked.prefixBytes,
    divergenceOffset: tracked.divergenceOffset,
    divergenceReason: tracked.divergenceReason,
  });
  assert.ok(event);

  withTempDir((dir) => {
    const file = resolveLedgerFile({ cwd: dir, env: {} });
    assert.equal(appendSpendEvent(file, event).status, "added");

    const text = readFileSync(file, "utf-8");
    assert.ok(!text.includes(SECRET_FRAGMENT), "账本文件里出现了请求明文片段");
    assert.ok(text.includes(tracked.callSite), "账本文件里缺少归组键");

    const [readBack] = readSpendEvents(file);
    assert.equal(readBack.callSite, tracked.callSite);
    assert.equal(readBack.prefixBytes, tracked.prefixBytes);
    assert.equal(readBack.divergenceOffset, tracked.divergenceOffset);
    assert.equal(readBack.divergenceReason, tracked.divergenceReason);
  });
});
