/**
 * T-014 浪费归因自检：`/waste` 文案（含证据）+ widget Top3 + 定点提醒节流 + 空态 + 金额口径。
 * 运行：node --test test/waste.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Finding } from "../lib/attribution.ts";
import {
  createSpendEvent,
  type SpendCost,
  type SpendEvent,
  type SpendUsage,
} from "../lib/ledger.ts";
import { appendSpendEvent, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  COST_BASIS_LABEL,
  buildWasteReport,
  buildWasteReportFromEvents,
  createNotifyState,
  findingsFromLedgerEvents,
  markNotified,
  renderWasteReport,
  renderWasteWidget,
  shouldNotifyWaste,
  topWasteItems,
} from "../lib/waste.ts";
import {
  WASTE_COMMAND_DESCRIPTION,
  WASTE_COMMAND_NAME,
  WASTE_WIDGET_KEY,
  collectWasteReport,
  renderWasteReportText,
  resetWasteNotifyState,
  runWasteCommand,
} from "../commands/waste.ts";

/** 固定时间戳（ISO），便于稳定断言。 */
const T1 = "2026-12-10T09:00:00.000Z";
const T2 = "2026-12-10T09:00:01.000Z";
const T3 = "2026-12-10T09:00:10.000Z";
const T4 = "2026-12-10T09:00:11.000Z";

/** 捕获事件可覆盖的字段。 */
type CaptureOverrides = {
  messageId?: string;
  ts?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  callSite?: string;
  prefixBytes?: number;
  divergenceOffset?: number;
  divergenceReason?: string;
};

/** usage 事件可覆盖的字段。 */
type UsageOverrides = {
  messageId?: string;
  ts?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  usage?: Partial<SpendUsage>;
  cost?: Partial<SpendCost>;
};

/** 造一条捕获事件（提供归组键与分叉信息）。 */
function captureEvent(overrides: CaptureOverrides = {}): SpendEvent {
  return createSpendEvent({
    kind: "capture",
    sessionId: "sess-1",
    messageId: "cap-1",
    ts: T1,
    provider: "anthropic",
    model: "claude-opus-5",
    callSite: "tool:read_file:ab12cd34",
    ...overrides,
  });
}

/** 造一条 usage 事件（成本落在 input 侧 → 即「未命中缓存的输入侧成本」）。 */
function usageEvent(overrides: UsageOverrides = {}): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "sess-1",
    messageId: "msg-1",
    ts: T2,
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 12000, output: 500, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 1.8, input: 1.8, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  });
}

/**
 * 一个「同 call site 连续两次请求」的样本：
 * 第一次冷启动（$1.80），第二次前缀漂移（$0.42，分叉偏移 1024 字节）。
 */
function driftSample(): SpendEvent[] {
  return [
    captureEvent({ messageId: "cap-1", ts: T1, callSite: "tool:read_file:ab12cd34" }),
    usageEvent({ messageId: "msg-1", ts: T2 }),
    captureEvent({
      messageId: "cap-2",
      ts: T3,
      callSite: "tool:read_file:ab12cd34",
      prefixBytes: 1024,
      divergenceOffset: 1024,
      divergenceReason: "timestamp",
    }),
    usageEvent({ messageId: "msg-2", ts: T4, cost: { total: 0.42, input: 0.42 } }),
  ];
}

test("账本事件推导 findings：同 call site 产出冷启动与前缀漂移", () => {
  const findings = findingsFromLedgerEvents(driftSample());
  assert.equal(findings.length, 2);

  const drift = findings.find((finding) => finding.type === "prefix-drift");
  assert.ok(drift, `没有 prefix-drift finding：${JSON.stringify(findings)}`);
  assert.equal(drift.callSite, "tool:read_file:ab12cd34");
  assert.equal(drift.byteOffset, 1024);
  assert.equal(drift.costImpactUsd, 0.42);

  const cold = findings.find((finding) => finding.type === "cold-start");
  assert.ok(cold, "没有 cold-start finding");
  assert.equal(cold.costImpactUsd, 1.8);
});

test("/waste 文案列出 findings，且每条含证据（call site、字节偏移、时间、金额）", () => {
  const report = buildWasteReportFromEvents(driftSample());
  const text = renderWasteReport(report);

  assert.ok(text.includes("call site: tool:read_file:ab12cd34"), text);
  assert.ok(text.includes("字节偏移: 1024"), text);
  assert.ok(text.includes("时间: 2026-12-10T09:00:11.000Z"), text);
  assert.ok(text.includes("金额影响: $0.42"), text);
  assert.ok(text.includes("金额影响: $1.80"), text);
  // 证据说明（为什么判定为这条 finding）
  assert.ok(text.includes("证据:"), text);
  assert.ok(text.includes("分叉点命中易变内容"), text);
  // 金额降序
  assert.ok(text.indexOf("金额影响: $1.80") < text.indexOf("金额影响: $0.42"), text);
});

test("T-026 /waste 小额金额影响不再显示 $0.00（自适应精度）", () => {
  const events = [
    captureEvent({ messageId: "cap-1", ts: T1, callSite: "tool:read_file:ab12cd34" }),
    usageEvent({ messageId: "msg-1", ts: T2, cost: { total: 0.0042, input: 0.0042 } }),
  ];

  const text = renderWasteReportText({ cwd: "/tmp/unused", events });

  assert.ok(text.includes("金额影响: $0.0042"), `小额金额应保留四位小数：${text}`);
  // 两位小数的写法（$0.00）不应出现：小额必须走自适应精度
  assert.ok(
    !/金额影响: \$\d+\.\d{2}(?!\d)/.test(text),
    `小额金额不应被显示成 $0.00：${text}`,
  );
  assert.ok(text.includes(COST_BASIS_LABEL), "金额口径未标注「目录估算」");
});

test("报告项按金额影响降序，金额两位小数并标注「目录估算」口径", () => {
  const report = buildWasteReportFromEvents(driftSample());

  assert.equal(report.items.length, 2);
  assert.equal(report.items[0].costImpactUsd, 1.8);
  assert.equal(report.items[1].costImpactUsd, 0.42);
  assert.equal(report.totalUsd, 2.22);
  assert.equal(report.costBasis, "catalog-estimate");

  const text = renderWasteReport(report);
  assert.ok(text.includes(COST_BASIS_LABEL), "文案未标注「目录估算」");
  assert.ok(text.includes("$2.22"), text);
  assert.ok(!text.includes("NaN"), "文案不应出现 NaN");
});

test("金额四舍五入到两位小数（$0.42 而不是 $0.4212）", () => {
  const events = [
    captureEvent({ messageId: "cap-1", ts: T1, callSite: "tool:x:11111111" }),
    usageEvent({
      messageId: "msg-1",
      ts: T2,
      cost: { total: 0.4212, input: 0.4212 },
    }),
  ];
  const text = renderWasteReport(buildWasteReportFromEvents(events));

  assert.ok(text.includes("$0.42"), text);
  assert.ok(!text.includes("$0.4212"), text);
});

test("widget 渲染 Top3 浪费点：不超过 3 条且按金额降序", () => {
  // 四个不同 call site，各触发一次冷启动，金额各不相同。
  const events: SpendEvent[] = [];
  const costs = [0.1, 0.2, 0.3, 0.4];
  costs.forEach((cost, index) => {
    const callSite = `tool:step_${index}:0000000${index}`;
    events.push(
      captureEvent({
        messageId: `cap-${index}`,
        ts: T1,
        callSite,
      }),
      usageEvent({
        messageId: `msg-${index}`,
        ts: T2,
        cost: { total: cost, input: cost },
      }),
    );
  });

  const report = buildWasteReportFromEvents(events);
  const widget = renderWasteWidget(report);

  assert.ok(widget[0].includes("Top3 浪费点"), widget.join("\n"));
  // 标题 + 3 条明细 + 合计行
  assert.equal(widget.length, 5, widget.join("\n"));
  assert.ok(widget[1].includes("$0.40"), widget.join("\n"));
  assert.ok(widget[2].includes("$0.30"), widget.join("\n"));
  assert.ok(widget[3].includes("$0.20"), widget.join("\n"));
  assert.ok(!widget.join("\n").includes("$0.10"), "Top3 不应包含第 4 名");

  const top = topWasteItems(report, 3);
  assert.equal(top.length, 3);
  assert.equal(top[0].costImpactUsd, 0.4);
  assert.equal(top[2].costImpactUsd, 0.2);
  assert.equal(topWasteItems(report, 2).length, 2);
  assert.equal(topWasteItems(report, 0).length, 0);
});

test("同一 call site 只提醒一次；不同 call site 各提醒一次", () => {
  // 两个不同 call site，各一次冷启动 → 两条 finding。
  const findings: Finding[] = findingsFromLedgerEvents([
    captureEvent({ messageId: "cap-1", ts: T1, callSite: "tool:read_file:ab12cd34" }),
    usageEvent({ messageId: "msg-1", ts: T2 }),
    captureEvent({ messageId: "cap-2", ts: T3, callSite: "tool:write_file:99999999" }),
    usageEvent({ messageId: "msg-2", ts: T4 }),
  ]);
  assert.equal(findings.length, 2);
  assert.notEqual(findings[0].callSite, findings[1].callSite);

  let state = createNotifyState();
  assert.equal(state.notifiedCallSites.length, 0);

  // 同一个 call site：第一次 true，提醒后 false。
  assert.equal(shouldNotifyWaste(state, findings[0]), true);
  state = markNotified(state, findings[0]);
  assert.equal(shouldNotifyWaste(state, findings[0]), false);
  assert.equal(state.notifiedCallSites.length, 1);
  assert.equal(state.notifiedCallSites[0], findings[0].callSite);

  // 重复 markNotified 幂等。
  state = markNotified(state, findings[0]);
  assert.equal(state.notifiedCallSites.length, 1);

  // 不同 call site：各自提醒一次。
  const other = findings[1];
  assert.equal(shouldNotifyWaste(state, other), true);
  state = markNotified(state, other);
  assert.equal(state.notifiedCallSites.length, 2);
  assert.equal(shouldNotifyWaste(state, other), false);
  assert.equal(shouldNotifyWaste(state, findings[0]), false);
});

test("无数据时给出友好空态，不抛错", () => {
  const report = buildWasteReport([]);
  assert.equal(report.hasData, false);
  assert.equal(report.items.length, 0);
  assert.equal(report.totalUsd, 0);

  const text = renderWasteReport(report);
  assert.ok(text.includes("还没有可归因的浪费记录"), text);
  assert.ok(!text.includes("NaN"), text);

  const widget = renderWasteWidget(report);
  assert.ok(widget[0].includes("Top3 浪费点"), widget.join("\n"));
  assert.ok(widget.join("\n").includes("暂无浪费归因"), widget.join("\n"));
});

test("命令薄壳：读账本 → notify 输出清单 + 写 widget", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-waste-cmd-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir });
    for (const event of driftSample()) {
      appendSpendEvent(file, event);
    }

    const notified: Array<{ message: string; type?: string }> = [];
    const widgets: Array<[string, string[]]> = [];
    const text = runWasteCommand({
      cwd: workdir,
      sessionManager: { getSessionId: () => "sess-1" },
      ui: {
        notify: (message: string, type?: "info" | "warning" | "error") =>
          notified.push({ message, type }),
        setWidget: (key: string, lines: string[]) => widgets.push([key, lines]),
      },
    });

    assert.ok(text.includes("call site: tool:read_file:ab12cd34"), text);
    assert.ok(text.includes("字节偏移: 1024"), text);
    assert.ok(notified.length >= 1, "命令未通过 notify 输出");
    assert.equal(notified[0].message, text);

    assert.equal(widgets.length, 1);
    assert.equal(widgets[0][0], WASTE_WIDGET_KEY);
    assert.ok(widgets[0][1][0].includes("Top3 浪费点"), widgets[0][1].join("\n"));
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("定点提醒：同一 call site 只提醒一次（重复执行 /waste 不再刷屏）", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "pi-spendscope-waste-notify-"));
  try {
    resetWasteNotifyState();
    const file = resolveLedgerFile({ cwd: workdir });
    for (const event of driftSample()) {
      appendSpendEvent(file, event);
    }

    const alerts: string[] = [];
    const run = (): void => {
      runWasteCommand({
        cwd: workdir,
        sessionManager: { getSessionId: () => "sess-1" },
        ui: {
          notify: (message: string) => {
            if (message.includes("浪费提醒")) alerts.push(message);
          },
        },
      });
    };

    run();
    const firstCount = alerts.length;
    assert.ok(firstCount >= 1, "第一次执行没有定点提醒");

    run();
    assert.equal(alerts.length, firstCount, "同一 call site 被重复提醒");
    assert.ok(alerts[0].includes("tool:read_file:ab12cd34"), alerts[0]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("账本读不到时退化为空态而不是报错", () => {
  const missing = path.join(tmpdir(), "pi-spendscope-waste-missing-dir");
  const report = collectWasteReport({ cwd: missing, env: {}, sessionId: "sess-1" });

  assert.equal(report.hasData, false);
  const text = renderWasteReportText({ cwd: missing, env: {}, sessionId: "sess-1" });
  assert.ok(text.includes("还没有可归因的浪费记录"), text);
});

test("命令常量：名称与描述可用于 index.ts 接线", () => {
  assert.equal(WASTE_COMMAND_NAME, "waste");
  assert.ok(WASTE_COMMAND_DESCRIPTION.length > 0);
});
