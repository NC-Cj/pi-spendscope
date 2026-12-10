/**
 * T-005 请求捕获与规范化自检：规范化 / 前缀指纹 / 明文隔离 / 捕获模式。
 * 运行：node --test test/prefix.test.ts
 *
 * 覆盖验收点：
 * ① 两条仅时间戳不同的请求 payload → 规范化后完全相同；
 * ② requestHash 稳定（相同 payload 同哈希、不同 payload 不同哈希）；
 * ③ hash 模式下账本事件与账本文件都不含请求明文；
 * ④ 规范化规则本身独立可测（键序无关、易变字段剔除、易变值归一化）；
 * ⑤ off 模式不捕获、full 模式带 containsPlaintext 标记。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CAPTURE_MODE_ENV,
  CAPTURE_MODES,
  DEFAULT_CAPTURE_MODE,
  DEFAULT_SNIPPET_BYTES,
  VOLATILE_PLACEHOLDER,
  canonicalizePayload,
  hashPrefix,
  isCaptureMode,
  requestHash,
  resolveCaptureMode,
  stableStringify,
} from "../lib/prefix.ts";
import { buildCaptureEvent } from "../lib/collector.ts";
import { aggregate } from "../lib/ledger.ts";
import { appendSpendEvent, readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import piSpendscope from "../index.ts";

/** 测试用的请求明文（断言账本里不能出现它）。 */
const PROMPT = "请把这份季度财报压缩成 300 字，并标出所有风险点";
/** 明文片段（比整句更容易在别处出现，用作更强的断言）。 */
const SECRET_FRAGMENT = "季度财报";

/** 造一个 provider 请求 payload。 */
function makePayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-5",
    messages: [{ role: "user", content: PROMPT }],
    temperature: 0.2,
    ...extra,
  };
}

/** 临时目录 + 清理。 */
function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "spendscope-t005-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("① 仅时间戳不同的两条 payload 规范化后完全相同", () => {
  const first = makePayload({ timestamp: "2026-12-10T10:00:00.000Z" });
  const second = makePayload({ timestamp: "2026-12-10T11:22:33.000Z" });

  const canonicalFirst = canonicalizePayload(first);
  const canonicalSecond = canonicalizePayload(second);
  assert.deepEqual(canonicalFirst, canonicalSecond);
  assert.equal(stableStringify(canonicalFirst), stableStringify(canonicalSecond));
  assert.equal(requestHash(first), requestHash(second));
});

test("① 易变字段（stream / 追踪 id / 随机 id）不同也不影响指纹", () => {
  const first = makePayload({
    stream: true,
    trace_id: "trace-aaa",
    request_id: "req-aaa",
    uuid: "11111111-2222-3333-4444-555555555555",
    nonce: "n-aaa",
  });
  const second = makePayload({
    stream: false,
    trace_id: "trace-bbb",
    request_id: "req-bbb",
    uuid: "99999999-8888-7777-6666-555555555555",
    nonce: "n-bbb",
  });

  assert.equal(stableStringify(canonicalizePayload(first)), stableStringify(canonicalizePayload(second)));
  assert.equal(requestHash(first), requestHash(second));
});

test("① 键名不规整的时间戳（值形态）也被归一化，两条 payload 仍相同", () => {
  const first = makePayload({ meta: { when: "2026-12-10T10:00:00.000Z" } });
  const second = makePayload({ meta: { when: "2026-12-11T10:00:00.000Z" } });

  const canonical = canonicalizePayload(first) as { meta: { when: string } };
  assert.equal(canonical.meta.when, VOLATILE_PLACEHOLDER);
  assert.equal(stableStringify(canonicalizePayload(first)), stableStringify(canonicalizePayload(second)));
});

test("② requestHash 稳定：相同 payload 同哈希，不同 payload 不同哈希", () => {
  const payload = makePayload();
  assert.equal(requestHash(payload), requestHash(payload));
  assert.match(requestHash(payload), /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(requestHash(payload), requestHash(makePayload({ temperature: 0.9 })));
  assert.notEqual(requestHash(payload), requestHash(makePayload({ messages: [{ role: "user", content: "别的话" }] })));
});

test("④ 规范化规则独立可测：键序无关、易变字段剔除、易变值归一化", () => {
  // 键序无关
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(requestHash({ model: "m", temperature: 1 }), requestHash({ temperature: 1, model: "m" }));

  // 易变字段被剔除
  const canonical = canonicalizePayload({
    model: "claude-opus-5",
    stream: true,
    stream_options: { include_usage: true },
    timestamp: "2026-12-10T10:00:00.000Z",
    created_at: "2026-12-10T10:00:00.000Z",
    ts: 1_768_000_000_000,
    trace_id: "trace-aaa",
    "x-request-id": "req-aaa",
    id: "random-id",
    uuid: "random-uuid",
    nonce: "random-nonce",
  }) as Record<string, unknown>;

  for (const key of [
    "stream",
    "stream_options",
    "timestamp",
    "created_at",
    "ts",
    "trace_id",
    "x-request-id",
    "id",
    "uuid",
    "nonce",
  ]) {
    assert.ok(!(key in canonical), `易变字段未剔除: ${key}`);
  }
  assert.equal(canonical.model, "claude-opus-5");

  // 易变值被归一化成固定占位符
  const volatile = canonicalizePayload({
    when: "2026-12-10T10:00:00.000Z",
    rid: "11111111-2222-3333-4444-555555555555",
    text: "普通内容",
  }) as Record<string, unknown>;
  assert.equal(volatile.when, VOLATILE_PLACEHOLDER);
  assert.equal(volatile.rid, VOLATILE_PLACEHOLDER);
  assert.equal(volatile.text, "普通内容");
});

test("④ hashPrefix：片段来自归一化骨架，不含内容，默认截断 200 字节", () => {
  const fingerprint = hashPrefix(makePayload());
  assert.match(fingerprint.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(fingerprint.hash, requestHash(makePayload()));
  assert.ok(fingerprint.bytes <= DEFAULT_SNIPPET_BYTES, `片段超长: ${fingerprint.bytes}`);
  assert.ok(!fingerprint.snippet.includes(SECRET_FRAGMENT));
  assert.ok(!fingerprint.snippet.includes(PROMPT));
  assert.ok(fingerprint.snippet.includes("<str>"), "骨架片段应保留结构占位符");
});

test("③ hash 模式：账本事件与账本文件都不含请求明文", () => {
  const event = buildCaptureEvent({
    payload: makePayload(),
    mode: "hash",
    sessionId: "sess-1",
    messageId: "cap-1",
  });
  assert.ok(event, "hash 模式应产出捕获事件");
  assert.equal(event.kind, "capture");
  assert.equal(event.captureMode, "hash");
  assert.equal(event.containsPlaintext, false);
  assert.match(event.requestHash ?? "", /^sha256:[0-9a-f]{64}$/);

  const serialized = JSON.stringify(event);
  assert.ok(!serialized.includes(PROMPT), "账本事件里出现了请求明文");
  assert.ok(!serialized.includes(SECRET_FRAGMENT), "账本事件里出现了请求明文片段");

  withTempDir((dir) => {
    const file = resolveLedgerFile({ cwd: dir, env: {} });
    const written = appendSpendEvent(file, event);
    assert.equal(written.status, "added");

    const text = readFileSync(file, "utf-8");
    assert.ok(!text.includes(PROMPT), "账本文件里出现了请求明文");
    assert.ok(!text.includes(SECRET_FRAGMENT), "账本文件里出现了请求明文片段");
    assert.ok(text.includes("sha256:"), "账本文件里应保留请求指纹");

    // 读回账本时指纹与片段不能丢。
    const readBack = readSpendEvents(file);
    assert.equal(readBack.length, 1);
    assert.equal(readBack[0].kind, "capture");
    assert.equal(readBack[0].requestHash, event.requestHash);
    assert.equal(readBack[0].prefixSnippet, event.prefixSnippet);

    // 捕获事件只计数，不污染金额口径。
    const summary = aggregate(readBack);
    assert.equal(summary.capture.count, 1);
    assert.equal(summary.usage.count, 0);
    assert.equal(summary.usage.totalCost, 0);
  });
});

test("⑤ off 模式不捕获；full 模式带 containsPlaintext 标记", () => {
  assert.equal(
    buildCaptureEvent({ payload: makePayload(), mode: "off", sessionId: "sess-1", messageId: "cap-1" }),
    null,
  );

  const full = buildCaptureEvent({
    payload: makePayload(),
    mode: "full",
    sessionId: "sess-1",
    messageId: "cap-2",
  });
  assert.ok(full);
  assert.equal(full.captureMode, "full");
  assert.equal(full.containsPlaintext, true);
  assert.ok(full.prefixSnippet?.includes(SECRET_FRAGMENT), "full 模式应保留内容片段");
  assert.ok(Buffer.byteLength(full.prefixSnippet ?? "", "utf-8") <= DEFAULT_SNIPPET_BYTES);
});

test("捕获模式机制：默认 hash，环境变量可切换，非法值回落 hash", () => {
  assert.deepEqual([...CAPTURE_MODES], ["off", "hash", "full"]);
  assert.equal(DEFAULT_CAPTURE_MODE, "hash");
  assert.equal(isCaptureMode("hash"), true);
  assert.equal(isCaptureMode("nope"), false);
  assert.equal(resolveCaptureMode({}), "hash");
  assert.equal(resolveCaptureMode({ [CAPTURE_MODE_ENV]: "full" }), "full");
  assert.equal(resolveCaptureMode({ [CAPTURE_MODE_ENV]: "OFF" }), "off");
  assert.equal(resolveCaptureMode({ [CAPTURE_MODE_ENV]: "whatever" }), "hash");
});

test("入口钩子：before_provider_request 只观察不改请求体，并写入指纹事件", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const stubPi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    registerCommand() {},
  };

  withTempDir((dir) => {
    const previous = process.env[CAPTURE_MODE_ENV];
    process.env[CAPTURE_MODE_ENV] = "hash";
    try {
      piSpendscope(stubPi as never);
      assert.ok(handlers.has("before_provider_request"), "未注册 before_provider_request 钩子");

      const ctx = {
        cwd: dir,
        sessionManager: { getSessionId: () => "sess-1" },
        ui: { notify: () => {} },
      };

      const returned = handlers.get("before_provider_request")!(
        { type: "before_provider_request", payload: makePayload() },
        ctx,
      );
      // 宿主要求 handler 返回 undefined，否则返回值会替换 provider 请求体。
      assert.equal(returned, undefined);

      const file = resolveLedgerFile({ cwd: dir, env: {} });
      const text = readFileSync(file, "utf-8");
      assert.ok(text.includes("sha256:"), "钩子未写入请求指纹");
      assert.ok(!text.includes(SECRET_FRAGMENT), "账本文件里出现了请求明文片段");
    } finally {
      if (previous === undefined) delete process.env[CAPTURE_MODE_ENV];
      else process.env[CAPTURE_MODE_ENV] = previous;
    }
  });
});
