/**
 * T-021 `/export` 命令自检：md / csv / html 三份文件导出 + 脱敏 + 路径回显。
 * 运行：node --test test/export.test.ts
 *
 * 覆盖验收点：
 * ① `/export` 写出三份文件并回显路径；
 * ② 导出内容里 `sk-` 样本被替换为 `***`（断言不含原密钥）；
 * ③ html 不含未转义 `<script`；
 * ④ 无数据时也能导出（空表 + 友好提示，不报错）；
 * ⑤ 可指定输出目录参数（含环境变量覆盖）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createSpendEvent, type SpendEvent } from "../lib/ledger.ts";
import { appendSpendEvent, resolveLedgerFile } from "../lib/ledger-store.ts";
import {
  EXPORT_BASE_NAME,
  EXPORT_COMMAND_DESCRIPTION,
  EXPORT_COMMAND_NAME,
  EXPORT_DIR_ENV,
  parseExportArgs,
  resolveExportDir,
  runExport,
  runExportCommand,
} from "../commands/export.ts";

/** 临时目录（写盘测试用；用完清理，绝不写仓库目录）。 */
function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "spendscope-export-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 捕获事件（提供 call site 证据，让归因能产出 finding）。 */
function captureEvent(callSite: string, ts: string, messageId: string): SpendEvent {
  return createSpendEvent({
    kind: "capture",
    sessionId: "sess-1",
    messageId,
    ts,
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0 },
    captureMode: "hash",
    requestHash: "a".repeat(64),
    callSite,
    prefixBytes: 100,
    divergenceOffset: 100,
    divergenceReason: "timestamp",
  });
}

/** usage 事件（普通模型调用）。 */
function usageEvent(ts: string, messageId: string): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "sess-1",
    messageId,
    ts,
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0.25, input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
}

/** usage 事件（真机 P0 场景：单次会话总花费只有 $0.0042）。 */
function tinyUsageEvent(ts: string, messageId: string): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "sess-1",
    messageId,
    ts,
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
    cost: { total: 0.0042, input: 0.0042, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
}

/** 采集 + usage 配对的一组事件（能产出一条 cold-start finding）。 */
function pairedEvents(callSite: string): SpendEvent[] {
  return [
    captureEvent(callSite, "2026-12-11T01:00:00.000Z", "cap-1"),
    usageEvent("2026-12-11T01:00:01.000Z", "msg-1"),
  ];
}

test("① /export 写出 md / csv / html 三份文件并回显路径", () => {
  withTempDir((dir) => {
    const notified: string[] = [];
    const result = runExport({
      cwd: dir,
      env: {},
      events: pairedEvents("tool:read:ab12"),
      ui: { notify: (message: string) => notified.push(message) },
    });

    assert.equal(result.ok, true);
    assert.ok(result.mdPath !== undefined, "mdPath 缺失");
    assert.ok(result.csvPath !== undefined, "csvPath 缺失");
    assert.ok(result.htmlPath !== undefined, "htmlPath 缺失");

    for (const file of [result.mdPath, result.csvPath, result.htmlPath]) {
      assert.ok(existsSync(file!), `导出文件不存在：${file}`);
      assert.ok(readFileSync(file!, "utf8").length > 0, `导出文件为空：${file}`);
    }

    // 默认输出目录：<cwd>/.pi/spendscope/exports/
    assert.ok(
      result.mdPath!.includes(join(".pi", "spendscope", "exports")),
      `默认输出目录不对：${result.mdPath}`,
    );
    assert.ok(result.mdPath!.endsWith(`${EXPORT_BASE_NAME}.md`), result.mdPath!);
    assert.ok(result.csvPath!.endsWith(`${EXPORT_BASE_NAME}.csv`), result.csvPath!);
    assert.ok(result.htmlPath!.endsWith(`${EXPORT_BASE_NAME}.html`), result.htmlPath!);

    // 回显：三个绝对路径 + 金额摘要（目录估算口径）。
    for (const file of [result.mdPath, result.csvPath, result.htmlPath]) {
      assert.ok(result.text.includes(file!), `回显缺少路径：${file}`);
    }
    assert.ok(result.text.includes("目录估算"), `回显未标注口径：${result.text}`);
    assert.ok(result.text.includes("$0.25"), `回显缺少金额：${result.text}`);

    assert.equal(notified.length, 1, "未通过 ui.notify 回显");
    assert.equal(notified[0], result.text);

    // 薄壳形态：runExportCommand 返回同一段文案。
    const shellText = runExportCommand({
      cwd: dir,
      env: {},
      events: pairedEvents("tool:read:ab12"),
    });
    assert.ok(shellText.includes("Markdown："), shellText);
  });
});

test("T-026 小额金额不再显示 $0.00（md / csv / html 与回显摘要都用自适应精度）", () => {
  withTempDir((dir) => {
    const events = [
      captureEvent("tool:read:ab12", "2026-12-11T01:00:00.000Z", "cap-1"),
      tinyUsageEvent("2026-12-11T01:00:01.000Z", "msg-1"),
    ];

    const result = runExport({ cwd: dir, env: {}, events });

    assert.equal(result.ok, true);
    const md = readFileSync(result.mdPath!, "utf8");
    const csv = readFileSync(result.csvPath!, "utf8");
    const html = readFileSync(result.htmlPath!, "utf8");

    assert.ok(md.includes("$0.0042"), `md 未保留自适应精度金额：${md}`);
    assert.ok(html.includes("$0.0042"), `html 未保留自适应精度金额：${html}`);
    // CSV 金额列保留小额（至少 4 位小数），不被舍成 0.00
    assert.ok(csv.includes("0.0042"), `csv 金额列丢失小额：${csv}`);
    assert.ok(!csv.includes(",0.00,"), `csv 金额列把小额舍成 0.00：${csv}`);
    // 回显摘要同样用自适应精度
    assert.ok(result.text.includes("$0.0042"), `回显未保留自适应精度金额：${result.text}`);
  });
});

test("② 导出内容里 sk- 样本被替换为 ***（三份文件都不含原密钥）", () => {
  withTempDir((dir) => {
    const secret = "sk-abc123SECRET456";
    const result = runExport({
      cwd: dir,
      env: {},
      events: pairedEvents(`tool:read:${secret}`),
    });

    assert.equal(result.ok, true);
    for (const file of [result.mdPath, result.csvPath, result.htmlPath]) {
      const text = readFileSync(file!, "utf8");
      assert.ok(!text.includes(secret), `导出文件仍含原密钥：${file}`);
      assert.ok(text.includes("***"), `导出文件缺脱敏占位符：${file}`);
    }
  });
});

test("③ html 不含未转义 <script", () => {
  withTempDir((dir) => {
    const result = runExport({
      cwd: dir,
      env: {},
      events: pairedEvents('tool:read:<script>alert("x")</script>'),
    });

    assert.equal(result.ok, true);
    const html = readFileSync(result.htmlPath!, "utf8");
    assert.ok(!/<script/i.test(html), "html 含未转义脚本片段");
    assert.ok(html.includes("&lt;script&gt;"), "html 未做尖括号转义");
  });
});

test("④ 无数据时也能导出（空表 + 友好提示，不报错）", () => {
  withTempDir((dir) => {
    const notified: string[] = [];
    const result = runExport({
      cwd: dir,
      env: {},
      events: [],
      ui: { notify: (message: string) => notified.push(message) },
    });

    assert.equal(result.ok, true);
    for (const file of [result.mdPath, result.csvPath, result.htmlPath]) {
      assert.ok(existsSync(file!), `空数据导出文件不存在：${file}`);
    }

    const md = readFileSync(result.mdPath!, "utf8");
    assert.ok(md.includes("（本次导出没有花费汇总数据）"), `md 空表提示缺失：${md}`);
    assert.ok(md.includes("（没有浪费点记录）"), `md 空 findings 提示缺失：${md}`);
    assert.ok(md.includes("账本里还没有记录"), `md 缺空态说明：${md}`);

    const csv = readFileSync(result.csvPath!, "utf8");
    assert.ok(csv.startsWith("section,name,"), `csv 表头缺失：${csv}`);
    assert.equal(csv.trimEnd().split("\n").length, 1, "空账本的 csv 应只有表头");

    const html = readFileSync(result.htmlPath!, "utf8");
    assert.ok(html.includes("（本次导出没有花费汇总数据）"), "html 空表提示缺失");

    assert.ok(result.text.includes("空报告"), `回显缺空态提示：${result.text}`);
    assert.ok(!result.text.includes("NaN"), `回显不应出现 NaN：${result.text}`);
    assert.equal(notified.length, 1);
  });
});

test("⑤ 可指定输出目录参数（并支持环境变量覆盖）", () => {
  withTempDir((dir) => {
    const target = join(dir, "custom-reports");
    const result = runExport({
      cwd: dir,
      env: {},
      args: target,
      events: pairedEvents("tool:read:ab12"),
    });

    assert.equal(result.ok, true);
    assert.ok(result.mdPath!.startsWith(target), `未写入指定目录：${result.mdPath}`);
    assert.ok(existsSync(result.mdPath!), result.mdPath!);
    assert.ok(existsSync(result.csvPath!), result.csvPath!);
    assert.ok(existsSync(result.htmlPath!), result.htmlPath!);

    // 环境变量覆盖（无参数时）。
    const envDir = join(dir, "env-reports");
    const envResult = runExport({
      cwd: dir,
      env: { [EXPORT_DIR_ENV]: envDir },
      events: pairedEvents("tool:read:ab12"),
    });
    assert.equal(envResult.ok, true);
    assert.ok(envResult.mdPath!.startsWith(envDir), `环境变量未生效：${envResult.mdPath}`);
    assert.ok(existsSync(envResult.mdPath!), envResult.mdPath!);
  });
});

test("⑤ 相对目录参数按 cwd 解析；非法参数友好提示且不写盘", () => {
  withTempDir((dir) => {
    const relative = runExport({
      cwd: dir,
      env: {},
      args: "reports",
      events: pairedEvents("tool:read:ab12"),
    });
    assert.equal(relative.ok, true);
    assert.equal(relative.mdPath, join(dir, "reports", `${EXPORT_BASE_NAME}.md`));

    // 非法参数：不抛错、给出提示、不写盘。
    const bad = runExport({
      cwd: dir,
      env: {},
      args: "--nope",
      events: pairedEvents("tool:read:ab12"),
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.error !== undefined, "非法参数应带错误说明");
    assert.ok(bad.text.includes("/export"), `提示应说明用法：${bad.text}`);
    assert.equal(bad.mdPath, undefined);
    assert.equal(bad.csvPath, undefined);
    assert.equal(bad.htmlPath, undefined);
    assert.ok(!existsSync(join(dir, ".pi", "spendscope", "exports")), "非法参数不应写盘");
  });
});

test("从账本文件读取事件后导出（真实 IO 路径）", () => {
  withTempDir((dir) => {
    const file = resolveLedgerFile({ cwd: dir, env: {} });
    for (const event of pairedEvents("tool:read:ab12")) {
      appendSpendEvent(file, event);
    }

    const result = runExport({ cwd: dir, env: {} });
    assert.equal(result.ok, true);
    assert.ok(existsSync(result.mdPath!), result.mdPath!);

    const md = readFileSync(result.mdPath!, "utf8");
    assert.ok(md.includes("tool:read:ab12"), `md 缺 call site：${md}`);
    assert.ok(md.includes("目录估算"), "md 缺口径标注");
  });
});

test("命令常量与参数解析的独立校验", () => {
  assert.equal(EXPORT_COMMAND_NAME, "export");
  assert.ok(EXPORT_COMMAND_DESCRIPTION.length > 0);

  assert.deepEqual(parseExportArgs(undefined), {});
  assert.deepEqual(parseExportArgs("  "), {});
  assert.deepEqual(parseExportArgs("./reports"), { dir: "./reports" });
  assert.ok(parseExportArgs("a b").error !== undefined);
  assert.ok(parseExportArgs("-x").error !== undefined);

  // 期望值用 resolve 推导，避免跨平台路径分隔符差异。
  assert.equal(
    resolveExportDir({ cwd: "/tmp/x", env: {} }),
    resolve("/tmp/x", ".pi", "spendscope", "exports"),
  );
  assert.equal(
    resolveExportDir({ cwd: "/tmp/x", env: { [EXPORT_DIR_ENV]: "/tmp/env-out" } }),
    resolve("/tmp/env-out"),
  );
  assert.equal(
    resolveExportDir({ cwd: "/tmp/x", env: { [EXPORT_DIR_ENV]: "/tmp/env-out" }, dir: "/tmp/cli" }),
    resolve("/tmp/cli"),
  );
  assert.equal(
    resolveExportDir({ cwd: "/tmp/x", env: {}, dir: "reports" }),
    resolve("/tmp/x", "reports"),
  );
});
