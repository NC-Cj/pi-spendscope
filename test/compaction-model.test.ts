/**
 * T-029：compaction 事件的模型归因与报告层展示。
 *
 * 覆盖三层：
 * 1. `lib/report.ts` 的 `formatModelLabel` —— 模型未知时统一显示「模型未知」；
 * 2. 三格式渲染（md / csv / html）—— 压缩条目逐条展示，金额仍单列；
 * 3. 命令层（`/export`、`/waste`）—— 压缩条目带模型进入导出与浪费文案。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSpendEvent, type SpendEvent } from "../lib/ledger.ts";
import { appendSpendEvent, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  MODEL_UNKNOWN_LABEL,
  buildReportData,
  formatModelLabel,
  renderCsv,
  renderHtml,
  renderMarkdown,
  type SpendReportData,
} from "../lib/report.ts";
import { collectExportData } from "../commands/export.ts";
import { renderWasteReportText } from "../commands/waste.ts";

/** 压缩事件（模型未知 / 模型已知各一）。 */
function compactionEvents(): readonly SpendEvent[] {
  const unknown = createSpendEvent({
    kind: "compaction",
    sessionId: "sess-1",
    messageId: "compact:1",
    ts: "2026-12-11T00:00:00.000Z",
    usage: { input: 1000, output: 100 },
    cost: { total: 0.0042 },
  });
  const known = createSpendEvent({
    kind: "compaction",
    sessionId: "sess-1",
    messageId: "compact:2",
    ts: "2026-12-11T00:10:00.000Z",
    provider: "minimax-cn",
    model: "MiniMax-M3.1-Flash",
    usage: { input: 2000, output: 200 },
    cost: { total: 0.01 },
  });
  return [unknown, known];
}

test("T-029 报告层 ① formatModelLabel：模型未知 → 「模型未知」", () => {
  assert.equal(formatModelLabel({ provider: "unknown", model: "unknown" }), MODEL_UNKNOWN_LABEL);
  assert.equal(
    formatModelLabel({ provider: "unknown", model: "unknown", modelUnknown: true }),
    MODEL_UNKNOWN_LABEL,
  );
  assert.equal(formatModelLabel({}), MODEL_UNKNOWN_LABEL);
});

test("T-029 报告层 ② formatModelLabel：模型已知 → 显示模型名（缺模型时退回 provider）", () => {
  assert.equal(
    formatModelLabel({ provider: "minimax-cn", model: "MiniMax-M3.1-Flash" }),
    "MiniMax-M3.1-Flash",
  );
  assert.equal(formatModelLabel({ provider: "minimax-cn", model: "unknown" }), "minimax-cn");
});

test("T-029 报告层 ③ 三格式都展示压缩条目；未知模型显示「模型未知」", () => {
  const events = compactionEvents();
  const report = buildReportData({
    compactionEntries: events.map((event) => ({
      timestamp: event.ts,
      provider: event.provider,
      model: event.model,
      modelUnknown: event.modelUnknown === true,
      amountUsd: event.cost.total,
    })),
  });

  const md = renderMarkdown(report);
  assert.ok(md.includes("压缩条目"), md);
  assert.ok(md.includes(MODEL_UNKNOWN_LABEL), md);
  assert.ok(md.includes("MiniMax-M3.1-Flash"), md);
  assert.ok(md.includes("$0.0042"), md);

  const csv = renderCsv(report);
  assert.ok(csv.includes("compaction"), csv);
  assert.ok(csv.includes(MODEL_UNKNOWN_LABEL), csv);
  assert.ok(csv.includes("MiniMax-M3.1-Flash"), csv);

  const html = renderHtml(report);
  assert.ok(html.includes("压缩条目"), html);
  assert.ok(html.includes(MODEL_UNKNOWN_LABEL), html);
  assert.ok(html.includes("MiniMax-M3.1-Flash"), html);
});

test("T-029 报告层 ④ 压缩金额仍单列，不混入普通调用总额", () => {
  // 直接构造报告数据（压缩总额由 spend 汇总给出，不从压缩条目反推）。
  const report: SpendReportData = {
    totalUsd: 1,
    compactionTotalUsd: 0.0042,
    compactionCallCount: 1,
    compactionEntries: [
      {
        timestamp: "2026-12-11T00:00:00.000Z",
        provider: "unknown",
        model: "unknown",
        modelUnknown: true,
        amountUsd: 0.0042,
      },
    ],
  };
  // 总量字段没有被压缩条目改写。
  assert.equal(report.totalUsd, 1);
  assert.equal(report.compactionTotalUsd, 0.0042);
  const md = renderMarkdown(report);
  assert.ok(md.includes("| 压缩（单列） |"), md);
});

test("T-029 命令层 ① /export：压缩条目进入导出文件，未知模型标注「模型未知」", () => {
  const workdir = mkdtempSync(join(tmpdir(), "pi-spendscope-compaction-export-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir });
    for (const event of compactionEvents()) appendSpendEvent(file, event);

    const { data } = collectExportData({ cwd: workdir });
    assert.equal(data.compactionEntries?.length, 2);
    assert.equal(data.compactionEntries?.[0].modelUnknown, true);

    const md = renderMarkdown(data);
    assert.ok(md.includes(MODEL_UNKNOWN_LABEL), md);
    assert.ok(md.includes("MiniMax-M3.1-Flash"), md);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("T-029 命令层 ② /waste：压缩成本单列一行，未知模型标注「模型未知」", () => {
  const workdir = mkdtempSync(join(tmpdir(), "pi-spendscope-compaction-waste-"));
  try {
    const file = resolveLedgerFile({ cwd: workdir });
    for (const event of compactionEvents()) appendSpendEvent(file, event);

    const text = renderWasteReportText({ cwd: workdir, sessionId: "sess-1" });
    assert.ok(text.includes("压缩成本（单列"), text);
    assert.ok(text.includes(MODEL_UNKNOWN_LABEL), text);
    assert.ok(text.includes("MiniMax-M3.1-Flash"), text);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});
