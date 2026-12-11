/**
 * T-003 花费展示自检：今日 / 本会话汇总 + `/spend` 文案 + 状态栏文本 + 空态。
 * 运行：node --test test/spend.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSpendEvent, type SpendEvent } from "../lib/ledger.ts";
import { appendSpendEvent, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  COST_BASIS_LABEL,
  buildSpendReport,
  formatSpendReport,
  formatStatusText,
  formatUsd,
  isOnLocalDay,
  localDayKey,
} from "../lib/spend.ts";
import {
  SPEND_COMMAND_NAME,
  collectSpendReport,
  renderSpendReport,
  runSpendCommand,
} from "../commands/spend.ts";
import piSpendscope, { SPEND_STATUS_KEY } from "../index.ts";

/** 固定的「今天」（本地时区 2026-12-10 中午），便于稳定断言。 */
const TODAY = new Date(2026, 11, 10, 12, 0, 0);

/** 本地时区当天 09:00 的时间戳（ISO）。 */
function todayAt(hour: number): string {
  return new Date(2026, 11, 10, hour, 0, 0).toISOString();
}

/** 造一条 usage 事件。 */
function usageEvent(overrides: Partial<SpendEvent> = {}): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "sess-1",
    messageId: "msg-1",
    ts: todayAt(9),
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0.25, input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  });
}

/** 造一条 compaction 事件。 */
function compactionEvent(overrides: Partial<SpendEvent> = {}): SpendEvent {
  return createSpendEvent({
    kind: "compaction",
    sessionId: "sess-1",
    messageId: "compact:abc123",
    ts: todayAt(10),
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 20000, output: 500, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0.5, input: 0.4, output: 0.1, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  });
}

test("今日总额等于注入事件的 sum（普通调用口径）", () => {
  const events = [
    usageEvent({ messageId: "msg-1", cost: { total: 0.25 } as never }),
    usageEvent({ messageId: "msg-2", ts: todayAt(10), cost: { total: 0.75 } as never }),
  ];
  const expected = events.reduce((acc, event) => acc + event.cost.total, 0);

  const report = buildSpendReport(events, { today: TODAY, sessionId: "sess-1" });
  assert.equal(report.todayTotal, expected);
  assert.equal(report.todayTotal, 1);
  assert.equal(report.todayCallCount, 2);
  assert.equal(report.hasTodayData, true);
});

test("/spend 输出今日总额，数值与注入事件的 sum 相等", () => {
  const events = [
    usageEvent({ messageId: "msg-1", cost: { total: 0.25 } as never }),
    usageEvent({ messageId: "msg-2", ts: todayAt(10), cost: { total: 0.75 } as never }),
  ];
  const expected = events.reduce((acc, event) => acc + event.cost.total, 0);

  const text = renderSpendReport({
    cwd: "/tmp/unused",
    sessionId: "sess-1",
    today: TODAY,
    events,
  });

  const matched = /今日总额：\$([0-9.]+)/.exec(text);
  assert.ok(matched, `/spend 输出里没有今日总额：${text}`);
  assert.equal(Number(matched[1]), expected);
  assert.ok(text.includes(COST_BASIS_LABEL), "金额口径未标注「目录估算」");
});

test("T-026 小额花费不再显示 $0.00（自适应精度）", () => {
  const events = [usageEvent({ messageId: "msg-small", cost: { total: 0.0042 } as never })];

  const text = renderSpendReport({
    cwd: "/tmp/unused",
    sessionId: "sess-1",
    today: TODAY,
    events,
  });

  assert.ok(text.includes("今日总额：$0.0042"), `小额今日总额应保留四位小数：${text}`);
  // 两位小数的写法（$0.00）不应出现：小额必须走自适应精度
  assert.ok(
    !/今日总额：\$\d+\.\d{2}(?!\d)/.test(text),
    `小额金额不应被显示成 $0.00：${text}`,
  );
  assert.ok(text.includes(COST_BASIS_LABEL), "金额口径未标注「目录估算」");
});

test("状态栏文本含「今日 $」且金额固定两位小数", () => {
  const report = buildSpendReport(
    [usageEvent({ cost: { total: 0.4212 } as never })],
    { today: TODAY, sessionId: "sess-1" },
  );

  const status = formatStatusText(report);
  assert.ok(status.includes("今日 $"), `状态栏文本缺少「今日 $」：${status}`);
  assert.match(status, /今日 \$\d+\.\d{2}/);
  assert.equal(status, "今日 $0.42 · 目录估算");
});

test("金额格式化固定两位小数，非法数值按 0 处理", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.4212), "$0.42");
  assert.equal(formatUsd(12.3), "$12.30");
  assert.equal(formatUsd(1.005), "$1.00");
  assert.equal(formatUsd(Number.NaN), "$0.00");
});

test("无数据时给出友好空态，不抛错", () => {
  const report = buildSpendReport([], { today: TODAY, sessionId: "sess-1" });
  assert.equal(report.hasTodayData, false);
  assert.equal(report.todayTotal, 0);
  assert.equal(report.todayCallCount, 0);

  const text = formatSpendReport(report);
  assert.ok(text.includes("今天还没有花钱记录"), `空态文案缺失：${text}`);
  assert.ok(!text.includes("NaN"), "空态不应出现 NaN");

  // 空账本时命令同样不报错
  const commandText = renderSpendReport({
    cwd: path.join(tmpdir(), "pi-spendscope-empty-does-not-exist"),
    sessionId: "sess-1",
    today: TODAY,
  });
  assert.ok(commandText.includes("今天还没有花钱记录"));
});

test("压缩成本单列，不混入今日普通调用总额", () => {
  const events = [usageEvent({ cost: { total: 0.25 } as never }), compactionEvent()];
  const report = buildSpendReport(events, { today: TODAY, sessionId: "sess-1" });

  assert.equal(report.todayTotal, 0.25);
  assert.equal(report.todayCompactionTotal, 0.5);
  assert.equal(report.todayCompactionCount, 1);

  const text = formatSpendReport(report);
  assert.ok(text.includes("今日总额：$0.25"), text);
  assert.ok(text.includes("今日压缩（单列，不计入总额）：$0.50"), text);
});

test("本会话花费按 sessionId 过滤", () => {
  const events = [
    usageEvent({ messageId: "m-1", sessionId: "sess-1", cost: { total: 0.25 } as never }),
    usageEvent({ messageId: "m-2", sessionId: "sess-2", cost: { total: 0.75 } as never }),
  ];

  const report = buildSpendReport(events, { today: TODAY, sessionId: "sess-1" });
  assert.equal(report.todayTotal, 1, "今日总额覆盖所有会话");
  assert.equal(report.sessionTotal, 0.25, "本会话总额只含当前会话");
  assert.equal(report.sessionCallCount, 1);

  const text = formatSpendReport(report);
  assert.ok(text.includes("本会话总额：$0.25"), text);
});

test("「今天」按本地时区自然日判定，昨天的记录不计入今日", () => {
  const yesterday = new Date(2026, 11, 9, 23, 59, 0).toISOString();
  const justAfterMidnight = new Date(2026, 11, 10, 0, 0, 1).toISOString();

  assert.equal(localDayKey(TODAY), "2026-12-10");
  assert.equal(isOnLocalDay(yesterday, TODAY), false);
  assert.equal(isOnLocalDay(justAfterMidnight, TODAY), true);
  assert.equal(isOnLocalDay("not-a-date", TODAY), false);

  const report = buildSpendReport(
    [
      usageEvent({ messageId: "m-old", ts: yesterday, cost: { total: 9.99 } as never }),
      usageEvent({ messageId: "m-new", ts: justAfterMidnight, cost: { total: 0.25 } as never }),
    ],
    { today: TODAY, sessionId: "sess-1" },
  );
  assert.equal(report.todayTotal, 0.25);
  assert.equal(report.todayCallCount, 1);
});

test("重复事件按去重键只计一次", () => {
  const event = usageEvent({ cost: { total: 0.25 } as never });
  const report = buildSpendReport([event, usageEvent({ cost: { total: 0.25 } as never }), event], {
    today: TODAY,
    sessionId: "sess-1",
  });
  assert.equal(report.todayCallCount, 1);
  assert.equal(report.todayTotal, 0.25);
});

test("从账本文件读取并汇总（注入路径）", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-spend-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir, env: {} });
    appendSpendEvent(file, usageEvent({ messageId: "m-1", cost: { total: 0.25 } as never }));

    const report = collectSpendReport({
      cwd: workdir,
      env: {},
      sessionId: "sess-1",
      today: TODAY,
    });
    assert.equal(report.todayTotal, 0.25);
    assert.equal(report.todayCallCount, 1);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("命令薄壳：读账本 → notify 输出今日总额", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-spend-cmd-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir, env: {} });
    appendSpendEvent(
      file,
      usageEvent({ messageId: "m-1", ts: new Date().toISOString(), cost: { total: 0.25 } as never }),
    );

    const notified: string[] = [];
    const text = runSpendCommand({
      cwd: workdir,
      sessionManager: { getSessionId: () => "sess-1" },
      ui: { notify: (message: string) => notified.push(message) },
    });

    assert.equal(notified.length, 1);
    assert.ok(notified[0].includes("今日总额：$0.25"), notified[0]);
    assert.equal(text, notified[0]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("入口注册 /spend 命令，并在命令执行后刷新状态栏", async () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-spend-entry-"));
  try {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const stubPi = {
      on(event: string, handler: (event: unknown, ctx: unknown) => void) {
        handlers.set(event, handler);
      },
      registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, options);
      },
    };
    piSpendscope(stubPi as never);

    assert.ok(commands.has(SPEND_COMMAND_NAME), "入口未注册 /spend 命令");
    assert.equal(SPEND_COMMAND_NAME, "spend");

    const statuses: Array<[string, string | undefined]> = [];
    const ctx = {
      cwd: workdir,
      sessionManager: { getSessionId: () => "sess-1" },
      ui: {
        notify: () => {},
        setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
      },
    };

    // message_end 落账后，状态栏应显示今日花费
    handlers.get("message_end")!(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5",
          responseId: "resp-1",
          timestamp: Date.now(),
          usage: {
            input: 1000,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.25, input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
      ctx,
    );

    assert.ok(statuses.length > 0, "message_end 后未刷新状态栏");
    const [key, text] = statuses[statuses.length - 1];
    assert.equal(key, SPEND_STATUS_KEY);
    assert.ok(text?.includes("今日 $"), `状态栏文本缺少「今日 $」：${text}`);
    assert.match(text ?? "", /今日 \$\d+\.\d{2}/);

    // 命令执行同样刷新一次状态栏
    const before = statuses.length;
    await commands.get(SPEND_COMMAND_NAME)!.handler("", ctx);
    assert.ok(statuses.length > before, "命令执行后未刷新状态栏");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});
