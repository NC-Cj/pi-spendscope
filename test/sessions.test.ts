/**
 * 会话采集层 + `/reconcile` 命令测试。
 *
 * 覆盖验收点：
 * ① 父会话含子代理 usage + 独立子会话文件 → 合计只计一次（不双算）；
 * ② 父子关系被正确标注（子会话 id 可识别）；
 * ③ `/reconcile` 输出含插件总额 / Pi footer 值 / 差额三部分；
 * ④ 差额 ≥ 0.01 显式报「不一致」，< 0.01 报「一致」；
 * ⑤ 坏行 / 未知 type 不导致解析失败。
 *
 * 测试只在临时目录（mkdtemp）里写文件，用完清理；不碰 `~/.pi/agent/`。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildSessionIndex, collectReconcileInput, parseSessionFile, scanSessionFiles } from "../lib/sessions.ts";
import { reconcile, reconcileTotal } from "../lib/reconcile.ts";
import { runReconcileCommand } from "../commands/reconcile.ts";

/** 临时目录（写完即删）。 */
function makeTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "pi-spendscope-sessions-"));
}

/** 写一个 JSONL 文件（自动建父目录）。 */
function writeJsonl(file: string, lines: string[]): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

/** 会话 header 行。 */
function headerLine(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-12-10T11:12:03.676Z",
    cwd: "D:\\code\\example-project",
    ...extra,
  });
}

/** 消息条目行（带用量与金额，目录估算口径）。 */
function messageLine(id: string, cost: number): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-10T11:12:05.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      provider: "anthropic",
      model: "claude-test",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: {
          input: cost / 2,
          output: cost / 2,
          cacheRead: 0,
          cacheWrite: 0,
          total: cost,
          totalFromProvider: false,
        },
      },
    },
  });
}

/** 聚合 usage 条目行（父 transcript 里代表子会话花费的那条）。 */
function aggregatedUsageLine(id: string, cost: number): string {
  return JSON.stringify({
    type: "usage",
    id,
    kind: "subagent",
    provider: "anthropic",
    model: "claude-test",
    usage: {
      input: 200,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 300,
      cost: {
        input: cost / 2,
        output: cost / 2,
        cacheRead: 0,
        cacheWrite: 0,
        total: cost,
        totalFromProvider: false,
      },
    },
  });
}

/**
 * 造一份「父会话含子代理 usage + 独立子会话文件」的样本。
 *
 * @returns 临时目录与父会话文件路径。
 */
function makeParentChildFixture(): { dir: string; parentFile: string; childFile: string } {
  const dir = makeTempDir();
  const parentName = "2026-12-10T11-12-03-676Z_parent-01.jsonl";
  const parentFile = path.join(dir, parentName);
  writeJsonl(parentFile, [
    // 【T-025】会话 header 的 cwd 写成会话所在目录：`/reconcile` 现在按 cwd 收敛范围，
    // fixture 必须模拟「会话就在本目录」的真实情形（Pi 写入的就是项目 cwd）。
    headerLine("parent-01", { cwd: dir }),
    messageLine("m-main", 0.1),
    aggregatedUsageLine("u-agg-child", 0.3),
  ]);
  const stem = parentName.replace(/\.jsonl$/, "");
  const childFile = path.join(dir, stem, "child-01", "run-0", "session.jsonl");
  writeJsonl(childFile, [
    headerLine("child-01", { parentSession: parentFile, cwd: dir }),
    messageLine("m-child-1", 0.15),
    messageLine("m-child-2", 0.15),
  ]);
  return { dir, parentFile, childFile };
}

test("① 父会话含子代理 usage + 独立子会话文件 → 合计只计一次（不双算）", () => {
  const { dir } = makeParentChildFixture();
  try {
    const collected = collectReconcileInput(dir);
    // 父 0.10 + 父里的聚合子代理 0.30 + 子会话明细 0.30 = 0.70（错误口径）
    assert.equal(reconcileTotal(collected.sessions), 0.4);
    const result = reconcile(collected.sessions, 0.4);
    assert.ok(Math.abs(result.total - 0.4) < 1e-9, `插件总额应为 0.40，实际 ${result.total}`);
    assert.equal(result.status, "match");
    // 子会话的明细条目被整体剔除（dropped > 0）
    assert.ok(result.droppedEntries > 0, "子会话条目应被剔除");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("② 父子关系被正确标注（子会话 id 可识别）", () => {
  const { dir } = makeParentChildFixture();
  try {
    const collected = collectReconcileInput(dir);
    const index = collected.index;
    assert.equal(index.parentByChild.get("child-01"), "parent-01");
    assert.ok((index.childrenByParent.get("parent-01") ?? []).includes("child-01"));
    assert.ok((index.coveredChildren.get("parent-01") ?? []).includes("child-01"));
    const parentView = index.reconcileSessions.find((session) => session.sessionId === "parent-01");
    assert.ok(parentView);
    assert.ok((parentView.childSessionIds ?? []).includes("child-01"));
    const childView = index.reconcileSessions.find((session) => session.sessionId === "child-01");
    assert.ok(childView);
    for (const entry of childView.entries) {
      assert.equal(entry.parentSessionId, "parent-01");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("②b 没有 parentSession header 时按目录布局识别父子关系", () => {
  const dir = makeTempDir();
  try {
    const parentName = "2026-12-10T11-12-03-676Z_parent-02.jsonl";
    const parentFile = path.join(dir, parentName);
    writeJsonl(parentFile, [headerLine("parent-02"), messageLine("m-main", 0.1)]);
    const stem = parentName.replace(/\.jsonl$/, "");
    const childFile = path.join(dir, stem, "child-02", "run-0", "session.jsonl");
    writeJsonl(childFile, [headerLine("child-02"), messageLine("m-child", 0.2)]);

    const index = buildSessionIndex(
      [parseSessionFile(parentFile), parseSessionFile(childFile)],
    );
    assert.equal(index.parentByChild.get("child-02"), "parent-02");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("③ /reconcile 输出含插件总额 / Pi footer 值 / 差额三部分", () => {
  const { dir } = makeParentChildFixture();
  try {
    const text = runReconcileCommand({
      cwd: dir,
      env: { PI_SPENDSCOPE_SESSIONS_DIR: dir, PI_SPENDSCOPE_FOOTER_TOTAL: "0.4" },
      ui: { notify: () => {} },
    });
    assert.ok(text.includes("插件总额"), text);
    assert.ok(text.includes("Pi footer"), text);
    assert.ok(text.includes("差额"), text);
    assert.ok(text.includes("$0.40"), text);
    // 口径说明
    assert.ok(text.includes("目录估算"), text);
    assert.ok(text.includes("usage+compaction"), text);
    assert.ok(text.includes("$0.01"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("④ 差额 ≥ 0.01 时显式报「不一致」", () => {
  const { dir } = makeParentChildFixture();
  try {
    const text = runReconcileCommand({
      cwd: dir,
      env: { PI_SPENDSCOPE_SESSIONS_DIR: dir, PI_SPENDSCOPE_FOOTER_TOTAL: "0.3" },
      ui: { notify: () => {} },
    });
    assert.ok(text.includes("不一致"), text);
    assert.ok(text.includes("差额"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("④b 差额 < 0.01 时报「一致」", () => {
  const { dir } = makeParentChildFixture();
  try {
    const text = runReconcileCommand({
      cwd: dir,
      env: { PI_SPENDSCOPE_SESSIONS_DIR: dir, PI_SPENDSCOPE_FOOTER_TOTAL: "0.395" },
      ui: { notify: () => {} },
    });
    assert.ok(text.includes("一致"), text);
    assert.ok(!text.includes("不一致"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("④c footer 值不可得时说明「已跳过对账」，不假装一致", () => {
  const { dir } = makeParentChildFixture();
  try {
    const text = runReconcileCommand({
      cwd: dir,
      env: { PI_SPENDSCOPE_SESSIONS_DIR: dir },
      ui: { notify: () => {} },
    });
    assert.ok(text.includes("footer 值不可得，已跳过对账"), text);
    assert.ok(!text.includes("一致"), text);
    assert.ok(text.includes("插件总额"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤ 坏行 / 未知 type 不导致解析失败（跳过即可）", () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, "2026-12-10T11-12-03-676Z_broken.jsonl");
    writeJsonl(file, [
      headerLine("broken-01"),
      "{ this is not json",
      JSON.stringify({ type: "some_future_type", payload: { x: 1 } }),
      messageLine("m-ok", 0.05),
      JSON.stringify({ type: "message", id: "m-no-usage", message: { role: "assistant", content: [] } }),
      "",
    ]);
    const parsed = parseSessionFile(file);
    assert.equal(parsed.sessionId, "broken-01");
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].messageId, "m-ok");
    assert.ok(Math.abs(parsed.entries[0].cost?.total! - 0.05) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("扫描只认 Pi 会话文件（非会话 JSONL 被排除）", () => {
  const dir = makeTempDir();
  try {
    writeJsonl(path.join(dir, "2026-12-10T11-12-03-676Z_ok.jsonl"), [headerLine("ok-01")]);
    // subagent-artifacts 是 ACP 格式（无 type:"session" header），不是 Pi 会话文件
    writeJsonl(path.join(dir, "subagent-artifacts", "x_worker_transcript.jsonl"), [
      JSON.stringify({ role: "assistant", usage: { input: 10, output: 5 } }),
    ]);
    const files = scanSessionFiles(dir);
    assert.equal(files.length, 1);
    assert.ok(files[0].endsWith("2026-12-10T11-12-03-676Z_ok.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
