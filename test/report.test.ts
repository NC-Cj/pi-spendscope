/**
 * T-010 报告导出（md / csv / html）与脱敏自检。
 * 运行：node --test test/report.test.ts
 *
 * 覆盖验收点：
 * ① 三种格式（md / csv / html）都渲染且非空；
 * ② 写盘后三份文件都存在，csv 能被简单 split 解析（表头 + 行数），html 含表头标签；
 * ③ 含 `sk-` 的样本在三种格式里都被替换为 `***`（断言不含原密钥）；
 * ④ html 对 `<` `>` 做转义，输出中不出现未转义脚本片段；
 * ⑤ 数字与金额格式正确（两位小数）。
 *
 * 附加覆盖：脱敏规则（Bearer / xoxb / ghp_ / 长 base64）、递归脱敏、CSV 引号转义。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CSV_COLUMNS,
  buildReportData,
  escapeCsvField,
  exportReport,
  renderCsv,
  renderHtml,
  renderMarkdown,
  sanitizeText,
  sanitizeValue,
  type SpendReportData,
} from "../lib/report.ts";

/** 样本报告（字段刻意不含 ASCII 逗号，便于「简单 split」解析断言）。 */
function sampleReport(): SpendReportData {
  return {
    generatedAt: "2026-12-11T00:00:00.000Z",
    totalUsd: 1.23,
    todayTotalUsd: 0.42,
    todayCallCount: 3,
    sessionTotalUsd: 0.1,
    sessionCallCount: 1,
    compactionTotalUsd: 0.05,
    compactionCallCount: 1,
    findings: [
      {
        id: "prefix-drift#tool:read:ab12#2026-12-11T00:00:00.000Z",
        type: "prefix-drift",
        callSite: "tool:read:ab12",
        timestamp: "2026-12-11T00:00:00.000Z",
        costImpactUsd: 0.12,
        savingsUsd: 0.1,
        tier: "determined",
        confidence: "high",
        evidence: "公共前缀 100B < 稳定前缀 200B（分叉偏移 100B · timestamp）",
      },
    ],
    confirmedSavingsUsd: 0.75,
    potentialSavingsUsd: 0.5,
    currency: "USD",
    notes: ["口径：目录估算"],
  };
}

/** 含凭证与脚本片段的样本（用于脱敏 / 转义断言）。 */
function secretReport(): SpendReportData {
  const base = sampleReport();
  return {
    ...base,
    findings: [
      {
        ...base.findings![0],
        callSite: "tool:read:sk-abc123SECRET456",
        evidence: "Authorization: Bearer sk-abc123SECRET456 与 <script>alert(\"x\")</script> & 1 > 0",
      },
    ],
  };
}

/** 临时目录（写盘测试用；用完清理）。 */
function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "spendscope-report-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 简单 CSV 解析（支持引号转义），供断言使用。 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

test("① 三种格式都渲染且非空", () => {
  const report = sampleReport();
  const md = renderMarkdown(report);
  const csv = renderCsv(report);
  const html = renderHtml(report);

  assert.ok(md.length > 0, "markdown 不应为空");
  assert.ok(csv.length > 0, "csv 不应为空");
  assert.ok(html.length > 0, "html 不应为空");
  assert.ok(md.startsWith("# pi-spendscope 报告"), "markdown 标题缺失");
  assert.ok(csv.startsWith("section,name,"), "csv 表头缺失");
  assert.ok(html.includes("<html"), "html 文档结构缺失");
  assert.ok(html.includes("<th>"), "html 表头标签缺失");
});

test("① 口径标注：三种格式都写明「目录估算」", () => {
  const report = sampleReport();
  for (const text of [renderMarkdown(report), renderCsv(report), renderHtml(report)]) {
    assert.ok(text.includes("目录估算"), "金额口径标注缺失");
  }
});

test("② 写盘后三份文件都存在且可解析", () => {
  withTempDir((dir) => {
    const result = exportReport(sampleReport(), { format: "md", outDir: dir });

    assert.ok(result.mdPath !== undefined, "mdPath 缺失");
    assert.ok(result.csvPath !== undefined, "csvPath 缺失");
    assert.ok(result.htmlPath !== undefined, "htmlPath 缺失");
    assert.equal(result.primaryPath, result.mdPath);

    const md = readFileSync(result.mdPath!, "utf8");
    const csv = readFileSync(result.csvPath!, "utf8");
    const html = readFileSync(result.htmlPath!, "utf8");

    assert.ok(md.length > 0, "md 文件为空");
    assert.ok(csv.length > 0, "csv 文件为空");
    assert.ok(html.length > 0, "html 文件为空");

    // csv：简单 split 可解析（表头 + 每行列数一致）。
    const lines = csv.trimEnd().split("\n");
    const header = lines[0].split(",");
    assert.deepEqual(header, CSV_COLUMNS.slice());
    for (const line of lines.slice(1)) {
      assert.equal(
        line.split(",").length,
        CSV_COLUMNS.length,
        `csv 行字段数不一致：${line}`,
      );
    }
    // 行数 = 表头 + 6 条汇总 + 1 条 finding。
    assert.equal(lines.length, 8, "csv 行数与预期不符");

    // csv 用带引号的解析器再解析一次，内容一致。
    const parsed = parseCsv(csv);
    assert.equal(parsed.length, 8);
    assert.equal(parsed[0][0], "section");
    assert.equal(parsed.filter((row) => row[0] === "finding").length, 1);
    assert.equal(parsed.filter((row) => row[0] === "summary").length, 6);

    // html：含表头与表格。
    assert.ok(html.includes("<table>"), "html 表格缺失");
    assert.ok(html.includes("<th>项目</th>"), "html 表头缺失");
  });
});

test("② 不给 outDir 时不写盘（只返回渲染结果）", () => {
  const result = exportReport(sampleReport(), { format: "csv" });
  assert.equal(result.mdPath, undefined);
  assert.equal(result.csvPath, undefined);
  assert.equal(result.htmlPath, undefined);
  assert.ok(result.contents.md.length > 0);
  assert.ok(result.contents.csv.length > 0);
  assert.ok(result.contents.html.length > 0);
});

test("③ 含 sk- 的样本在三种格式里都被替换为 ***", () => {
  const report = secretReport();
  const outputs = [renderMarkdown(report), renderCsv(report), renderHtml(report)];

  for (const text of outputs) {
    assert.ok(!text.includes("sk-abc123SECRET456"), "原密钥仍出现在导出结果中");
    assert.ok(text.includes("***"), "脱敏占位符缺失");
  }
});

test("③ 脱敏规则覆盖 sk- / Bearer / xoxb- / ghp_ / 长 base64", () => {
  assert.equal(sanitizeText("sk-proj-ABC123"), "***");
  assert.equal(sanitizeText("Authorization: Bearer abcdef0123456789"), "Authorization: Bearer ***");
  assert.equal(sanitizeText("xoxb-1234567890-abcdef"), "***");
  assert.equal(sanitizeText("ghp_abcdefghijklmnopqrst"), "***");
  assert.equal(
    sanitizeText("payload QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqaw=="),
    "payload ***",
  );
  // 指纹（纯十六进制）不被长 base64 规则误伤。
  const sha256 = "a".repeat(64);
  assert.equal(sanitizeText(sha256), sha256);
});

test("③ 递归脱敏：对象与数组里的字符串都被处理", () => {
  const value = sanitizeValue({
    key: "sk-secret001",
    list: ["xoxb-abcdef", { nested: "Bearer token0123456789" }],
    count: 42,
    flag: true,
    nothing: null,
  });

  assert.equal(value.key, "***");
  assert.equal(value.list[0], "***");
  assert.equal(value.list[1].nested, "Bearer ***");
  assert.equal(value.count, 42);
  assert.equal(value.flag, true);
  assert.equal(value.nothing, null);
});

test("④ html 转义：不含未转义脚本片段", () => {
  const html = renderHtml(secretReport());

  assert.ok(!html.toLowerCase().includes("<script"), "html 含未转义脚本片段");
  assert.ok(html.includes("&lt;script&gt;"), "html 未做尖括号转义");
  assert.ok(html.includes("&amp;"), "html 未做 & 转义");
  assert.ok(html.includes("&quot;"), "html 未做引号转义");
  assert.ok(html.includes("1 &gt; 0"), "html 未转义 > ");
});

test("④ markdown / csv 不泄露凭证原文", () => {
  const report = secretReport();
  for (const text of [renderMarkdown(report), renderCsv(report)]) {
    assert.ok(!text.includes("sk-abc123SECRET456"), "导出结果含凭证原文");
  }
});

test("⑤ 金额格式正确（md / html 自适应精度，csv 至少四位小数）", () => {
  const report = sampleReport();
  const md = renderMarkdown(report);
  const csv = renderCsv(report);
  const html = renderHtml(report);

  assert.ok(md.includes("$1.23"), "md 总量格式错误");
  assert.ok(md.includes("$0.42"), "md 今日总额格式错误");
  assert.ok(html.includes("$1.23"), "html 总量格式错误");
  assert.ok(html.includes("$0.12"), "html 金额影响格式错误");

  const rows = parseCsv(csv);
  const total = rows.find((row) => row[1] === "总量");
  assert.ok(total !== undefined, "csv 缺总量行");
  // T-026：csv 金额列保留 ≥4 位小数（机器可读场景，不能把小额外的信息舍掉）
  assert.equal(total![4], "1.2300", "csv 金额应保留至少四位小数");
  const finding = rows.find((row) => row[0] === "finding");
  assert.ok(finding !== undefined, "csv 缺 finding 行");
  assert.equal(finding![4], "0.1200", "csv 金额应保留至少四位小数");
  assert.equal(finding![5], "0.1000", "csv 节省额应保留至少四位小数");
});

test("⑤ CSV 字段含逗号 / 引号时按 RFC4180 转义", () => {
  assert.equal(escapeCsvField("plain"), "plain");
  assert.equal(escapeCsvField("a,b"), '"a,b"');
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvField("line1\nline2"), '"line1\nline2"');

  const report = sampleReport();
  const csv = renderCsv({
    ...report,
    findings: [
      {
        ...report.findings![0],
        evidence: "前缀漂移, 命中 timestamp \"x\"",
      },
    ],
  });
  const rows = parseCsv(csv);
  const finding = rows.find((row) => row[0] === "finding");
  assert.ok(finding !== undefined);
  assert.equal(finding![9], '前缀漂移, 命中 timestamp "x"');
});

test("buildReportData：从 spend / findings 汇成报告数据", () => {
  const data = buildReportData({
    totalUsd: 0.5,
    spend: {
      todayTotal: 0.4,
      todayCallCount: 2,
      todayCompactionTotal: 0.05,
      todayCompactionCount: 1,
      sessionTotal: 0.1,
      sessionCallCount: 1,
      sessionCompactionTotal: 0,
      sessionCompactionCount: 0,
      currency: "USD",
      costBasis: "catalog-estimate",
      hasTodayData: true,
    },
    savings: { confirmedUsd: 0.2, potentialUsd: 0.1 },
  });

  assert.equal(data.todayTotalUsd, 0.4);
  assert.equal(data.sessionTotalUsd, 0.1);
  assert.equal(data.confirmedSavingsUsd, 0.2);
  assert.equal(data.potentialSavingsUsd, 0.1);
  assert.equal(data.totalUsd, 0.5);
  assert.ok(data.findings !== undefined && Array.isArray(data.findings));
});
