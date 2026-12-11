/**
 * T-002 账本自检：写入 / 去重 / 聚合口径 / 落盘位置。
 * 运行：node --test test/ledger.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  aggregate,
  createSpendEvent,
  dedupKey,
  normalizeCost,
  writeEvent,
  type SpendEvent,
} from "../lib/ledger.ts";
import {
  appendSpendEvent,
  loadLedgerSummary,
  readSpendEvents,
  resolveLedgerDir,
  resolveLedgerFile,
} from "../lib/ledger-store.ts";
import { buildCompactionEvent, buildUsageEvent, resolveMessageId } from "../lib/collector.ts";
import piSpendscope from "../index.ts";

/** 造一条 usage 事件。 */
function usageEvent(overrides: Partial<SpendEvent> = {}): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "sess-1",
    messageId: "msg-1",
    ts: "2026-12-10T10:00:00.000Z",
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 100 },
    cost: { total: 0.0123, input: 0.005, output: 0.004, cacheRead: 0.002, cacheWrite: 0.0013 },
    ...overrides,
  });
}

/** 造一条 compaction 事件。 */
function compactionEvent(overrides: Partial<SpendEvent> = {}): SpendEvent {
  return createSpendEvent({
    kind: "compaction",
    sessionId: "sess-1",
    messageId: "compact:abc123",
    ts: "2026-12-10T10:05:00.000Z",
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 20000, output: 500, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0.5, input: 0.4, output: 0.1, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  });
}

test("写入一条 usage 事件后，聚合总额等于该条 cost.total", () => {
  const event = usageEvent();
  const written = writeEvent([], event);
  assert.equal(written.status, "added");

  const summary = aggregate(written.events);
  assert.equal(summary.usage.count, 1);
  assert.equal(summary.usage.totalCost, event.cost.total);
  assert.equal(summary.usage.totalCost, 0.0123);
  assert.equal(summary.compaction.count, 0);
  assert.equal(summary.compaction.totalCost, 0);
  assert.equal(summary.costBasis, "catalog-estimate");
  assert.equal(summary.currency, "USD");
});

test("同一 (sessionId, messageId) 重复写入只计一次", () => {
  const event = usageEvent();
  const first = writeEvent([], event);
  const second = writeEvent(first.events, usageEvent({ cost: { total: 9.99 } as never }));

  assert.equal(second.status, "duplicate");
  assert.equal(second.events.length, 1);
  assert.equal(dedupKey(first.event), "sess-1|msg-1");

  const summary = aggregate(second.events);
  assert.equal(summary.usage.count, 1);
  assert.equal(summary.usage.totalCost, 0.0123);
});

test("compaction 事件单独统计列，不混入普通调用总额", () => {
  const usage = usageEvent();
  const compaction = compactionEvent();
  const events = writeEvent(writeEvent([], usage).events, compaction).events;

  const summary = aggregate(events);
  assert.equal(summary.usage.count, 1);
  assert.equal(summary.usage.totalCost, usage.cost.total);
  assert.equal(summary.compaction.count, 1);
  assert.equal(summary.compaction.totalCost, compaction.cost.total);
  // 压缩金额不出现在普通调用总额里
  assert.notEqual(summary.usage.totalCost, summary.compaction.totalCost);
  assert.equal(summary.totalEvents, 2);
});

test("compaction 事件缺少 messageId 时按 ts 生成去重键，重复写入不累加", () => {
  const first = writeEvent([], compactionEvent({ messageId: undefined }));
  const second = writeEvent(first.events, compactionEvent({ messageId: undefined }));

  assert.equal(second.status, "duplicate");
  assert.equal(aggregate(second.events).compaction.count, 1);
});

test("聚合阶段对重复事件也只计一次（防双算）", () => {
  const event = usageEvent();
  const summary = aggregate([event, usageEvent(), event]);
  assert.equal(summary.usage.count, 1);
  assert.equal(summary.usage.totalCost, event.cost.total);
});

test("金额缺 total 时由四项之和推导，token 缺省按 0 处理", () => {
  const cost = normalizeCost({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
  assert.equal(cost.total, 10);
  const event = createSpendEvent({ kind: "usage", sessionId: "s", messageId: "m" });
  assert.equal(event.usage.input, 0);
  assert.equal(event.cost.total, 0);
  assert.equal(event.currency, "USD");
});

test("账本落在项目 .pi/spendscope/ 下，可用环境变量覆盖", () => {
  const dir = resolveLedgerDir({ cwd: "/tmp/project", env: {} });
  assert.equal(dir, path.resolve("/tmp/project", ".pi", "spendscope"));
  assert.equal(resolveLedgerFile({ cwd: "/tmp/project", env: {} }), path.join(dir, "ledger.jsonl"));

  const overridden = resolveLedgerDir({ cwd: "/tmp/project", env: { PI_SPENDSCOPE_DIR: "/tmp/other" } });
  assert.equal(overridden, path.resolve("/tmp/other"));
});

test("落盘：JSONL 追加写入，重复事件不重复写行", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir, env: {} });
    const event = usageEvent();

    const first = appendSpendEvent(file, event);
    assert.equal(first.status, "added");
    assert.ok(existsSync(file), "账本文件未生成");

    const second = appendSpendEvent(file, usageEvent());
    assert.equal(second.status, "duplicate");

    const raw = readFileSync(file, "utf-8");
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 1, "重复写入不应产生第二行");
    const parsed = JSON.parse(lines[0]) as SpendEvent;
    assert.equal(parsed.messageId, "msg-1");
    assert.equal(parsed.kind, "usage");

    const events = readSpendEvents(file);
    assert.equal(events.length, 1);
    assert.equal(events[0].cost.total, 0.0123);

    const summary = loadLedgerSummary(file);
    assert.equal(summary.usage.totalCost, 0.0123);
    assert.equal(summary.usage.count, 1);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("采集映射：assistant 消息 → usage 事件，压缩条目 → compaction 事件", () => {
  const message = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-opus-5",
    responseId: "resp-42",
    timestamp: 1_768_000_000_000,
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 500,
      cacheWrite: 100,
      cost: { total: 0.0123, input: 0.005, output: 0.004, cacheRead: 0.002, cacheWrite: 0.0013 },
    },
  };

  const event = buildUsageEvent(message, "sess-1");
  assert.ok(event);
  assert.equal(event.kind, "usage");
  assert.equal(event.sessionId, "sess-1");
  assert.equal(event.messageId, "resp:resp-42");
  assert.equal(event.usage.input, 1000);
  assert.equal(event.cost.total, 0.0123);
  assert.equal(event.currency, "USD");

  // 同一消息对象重复派发 → 同一 messageId（去重键稳定）
  assert.equal(resolveMessageId(message), "resp:resp-42");

  // 无 usage 的消息不入账
  assert.equal(buildUsageEvent({ role: "user" }, "sess-1"), null);

  const compaction = buildCompactionEvent(
    {
      id: "abc123",
      timestamp: "2026-12-10T10:05:00.000Z",
      usage: {
        input: 20000,
        output: 500,
        cost: { total: 0.5, input: 0.4, output: 0.1 },
      },
    },
    "sess-1",
  );
  assert.ok(compaction);
  assert.equal(compaction.kind, "compaction");
  assert.equal(compaction.messageId, "compact:abc123");
  assert.equal(compaction.cost.total, 0.5);

  // 压缩条目无 usage 时不入账
  assert.equal(buildCompactionEvent({ id: "abc123" }, "sess-1"), null);
});

test("T-029 ① compaction 事件：opts 显式提供 provider/model → 取 opts 值且不标模型未知", () => {
  const event = buildCompactionEvent(
    {
      id: "abc123",
      timestamp: "2026-12-10T10:05:00.000Z",
      usage: { input: 20000, output: 500, cost: { total: 0.5, input: 0.4, output: 0.1 } },
    },
    "sess-1",
    { provider: "minimax-cn", model: "MiniMax-M3.1-Flash" },
  );
  assert.ok(event);
  assert.equal(event.kind, "compaction");
  assert.equal(event.provider, "minimax-cn");
  assert.equal(event.model, "MiniMax-M3.1-Flash");
  assert.notEqual(event.modelUnknown, true);
});

test("T-029 ② compaction 事件：无 opts 但 entry 带 provider/model → 取 entry 值", () => {
  const event = buildCompactionEvent(
    {
      id: "abc123",
      timestamp: "2026-12-10T10:05:00.000Z",
      provider: "anthropic",
      model: "claude-opus-5",
      usage: { input: 20000, output: 500, cost: { total: 0.5, input: 0.4, output: 0.1 } },
    },
    "sess-1",
  );
  assert.ok(event);
  assert.equal(event.provider, "anthropic");
  assert.equal(event.model, "claude-opus-5");
  assert.notEqual(event.modelUnknown, true);
});

test("T-029 ③ compaction 事件：opts 优先于 entry（opts 覆盖 entry 的同名字段）", () => {
  const event = buildCompactionEvent(
    {
      id: "abc123",
      provider: "anthropic",
      model: "claude-opus-5",
      usage: { input: 20000, output: 500, cost: { total: 0.5, input: 0.4, output: 0.1 } },
    },
    "sess-1",
    { provider: "minimax-cn", model: "MiniMax-M3.1-Flash" },
  );
  assert.ok(event);
  assert.equal(event.provider, "minimax-cn");
  assert.equal(event.model, "MiniMax-M3.1-Flash");
  assert.notEqual(event.modelUnknown, true);
});

test("T-029 ④ compaction 事件：provider/model 都取不到 → unknown 且标模型未知，金额不变", () => {
  const event = buildCompactionEvent(
    {
      id: "abc123",
      timestamp: "2026-12-10T10:05:00.000Z",
      usage: { input: 20000, output: 500, cost: { total: 0.5, input: 0.4, output: 0.1 } },
    },
    "sess-1",
  );
  assert.ok(event);
  assert.equal(event.provider, "unknown");
  assert.equal(event.model, "unknown");
  assert.equal(event.modelUnknown, true);
  // 模型未知不得改变金额口径：压缩金额仍按 usage.cost 正常记账。
  assert.equal(event.cost.total, 0.5);
  assert.equal(aggregate([event]).compaction.totalCost, 0.5);
  assert.equal(aggregate([event]).compaction.count, 1);
});

test("T-029 ⑤ compaction 事件：无 usage → 仍返回 null（既有行为不变）", () => {
  assert.equal(buildCompactionEvent({ id: "abc123" }, "sess-1"), null);
  assert.equal(
    buildCompactionEvent({ id: "abc123" }, "sess-1", {
      provider: "minimax-cn",
      model: "MiniMax-M3.1-Flash",
    }),
    null,
  );
});

test("入口钩子绑定：message_end / session_compact 落到账本文件", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-hook-"));
  try {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const stubPi = {
      on(event: string, handler: (event: unknown, ctx: unknown) => void) {
        handlers.set(event, handler);
      },
    };
    piSpendscope(stubPi as never);
    assert.ok(handlers.has("message_end"));
    assert.ok(handlers.has("session_compact"));

    const ctx = {
      cwd: workdir,
      sessionManager: { getSessionId: () => "sess-1" },
      ui: { notify: () => {} },
    };

    handlers.get("message_end")!(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5",
          responseId: "resp-1",
          timestamp: 1_768_000_000_000,
          usage: {
            input: 1000,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.0075, input: 0.005, output: 0.0025, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
      ctx,
    );

    handlers.get("session_compact")!(
      {
        type: "session_compact",
        compactionEntry: {
          id: "abc123",
          timestamp: "2026-12-10T10:05:00.000Z",
          usage: { input: 20000, output: 500, cost: { total: 0.5, input: 0.4, output: 0.1 } },
        },
      },
      ctx,
    );

    const file = resolveLedgerFile({ cwd: workdir, env: {} });
    assert.ok(existsSync(file), "钩子未生成账本文件");

    const summary = loadLedgerSummary(file);
    assert.equal(summary.usage.count, 1);
    assert.equal(summary.usage.totalCost, 0.0075);
    assert.equal(summary.compaction.count, 1);
    assert.equal(summary.compaction.totalCost, 0.5);
    // 压缩金额不混入普通调用总额
    assert.equal(summary.usage.totalCost, 0.0075);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});
