/**
 * 对账范围层（按 cwd 过滤会话）测试。
 *
 * 覆盖验收点：
 * ① 不同 cwd 的会话被排除，同 cwd 的会话保留；
 * ② 同一 cwd 的子会话仍然保留（不误删）；
 * ③ 没有 cwd 信息的会话默认保留（不静默丢数据），`strictCwd: true` 时排除；
 * ④ 路径比较大小写不敏感、路径分隔符归一化、末尾斜杠忽略；
 * ⑤ cwd 为空字符串的边界（不过滤 / 无 cwd 视为无信息）；
 * ⑥ `collectReconcileInputScoped` 端到端：过滤后的对账总额只含当前 cwd；
 * ⑦ 既有 `collectReconcileInput` 行为不变（默认不过滤，向后兼容）。
 *
 * 测试只在临时目录（mkdtemp）里写文件，用完清理；不碰 `~/.pi/agent/`。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  filterSessionsByCwd,
  isSameCwd,
  normalizeCwd,
  sessionInCwd,
} from "../lib/scope.ts";
import { collectReconcileInput, collectReconcileInputScoped } from "../lib/sessions.ts";
import { reconcileTotal } from "../lib/reconcile.ts";
import { runReconcileCommand } from "../commands/reconcile.ts";

/** 临时目录（写完即删）。 */
function makeTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "pi-spendscope-scope-"));
}

/** 写一个 JSONL 文件（自动建父目录）。 */
function writeJsonl(file: string, lines: string[]): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

/** 会话 header 行（`cwd` 可省略，模拟老版本会话文件）。 */
function headerLine(id: string, cwd?: string): string {
  const header: Record<string, unknown> = {
    type: "session",
    version: 3,
    id,
    timestamp: "2026-12-10T11:12:03.676Z",
  };
  if (cwd !== undefined) header.cwd = cwd;
  return JSON.stringify(header);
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

/** 造三个会话：同 cwd / 其它 cwd / 无 cwd。 */
function makeScopeFixture(dir: string, targetCwd: string): { same: string; other: string; legacy: string } {
  const same = path.join(dir, "2026-12-10T11-12-03-676Z_same.jsonl");
  const other = path.join(dir, "2026-12-10T12-00-00-000Z_other.jsonl");
  const legacy = path.join(dir, "2026-12-10T13-00-00-000Z_legacy.jsonl");
  writeJsonl(same, [headerLine("same", targetCwd), messageLine("m-same", 0.1)]);
  writeJsonl(other, [headerLine("other", "D:/other-project"), messageLine("m-other", 5.0)]);
  writeJsonl(legacy, [headerLine("legacy"), messageLine("m-legacy", 1.0)]);
  return { same, other, legacy };
}

test("① 不同 cwd 的会话被排除，同 cwd 的会话保留", () => {
  const sessions = [
    { sessionId: "a", cwd: "D:/work/proj" },
    { sessionId: "b", cwd: "D:/other" },
  ];
  const kept = filterSessionsByCwd(sessions, "D:/work/proj");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sessionId, "a");
  // 过滤不改入参
  assert.equal(sessions.length, 2);
});

test("② 同一 cwd 的子会话仍保留（不误删）", () => {
  const sessions = [
    { sessionId: "parent", cwd: "D:/work/proj" },
    { sessionId: "child", cwd: "D:/work/proj" },
    { sessionId: "other", cwd: "D:/elsewhere" },
  ];
  const kept = filterSessionsByCwd(sessions, "D:/work/proj");
  assert.deepEqual(kept.map((session) => session.sessionId), ["parent", "child"]);
});

test("③ 没有 cwd 信息的会话默认保留，strictCwd 开启时被排除", () => {
  const sessions = [
    { sessionId: "legacy" },
    { sessionId: "scoped", cwd: "D:/work/proj" },
  ];
  const lenient = filterSessionsByCwd(sessions, "D:/work/proj");
  assert.deepEqual(lenient.map((session) => session.sessionId), ["legacy", "scoped"]);
  const strict = filterSessionsByCwd(sessions, "D:/work/proj", { strictCwd: true });
  assert.deepEqual(strict.map((session) => session.sessionId), ["scoped"]);
});

test("④ 路径比较：大小写不敏感 + 分隔符归一化 + 末尾斜杠忽略", () => {
  assert.equal(normalizeCwd("D:\\Code\\example-project"), "d:/code/example-project");
  assert.equal(normalizeCwd("d:/code/example-project/"), "d:/code/example-project");
  assert.equal(normalizeCwd("D:/Code/example-project"), "d:/code/example-project");
  assert.ok(isSameCwd("D:\\Code\\example-project", "d:/code/example-project"));
  assert.ok(isSameCwd("D:/Code/example-project/", "D:/Code/example-project"));
  assert.ok(!isSameCwd("D:/code/example-project", "D:/code/other"));
  // 无 cwd 信息不算同一目录
  assert.ok(!isSameCwd("", "D:/code"));
  assert.ok(!isSameCwd(undefined, "D:/code"));
});

test("⑤ cwd 为空字符串的边界", () => {
  const sessions = [
    { sessionId: "a", cwd: "D:/work/proj" },
    { sessionId: "legacy" },
  ];
  // 目标 cwd 为空 → 不做过滤（保持既有行为）
  assert.equal(filterSessionsByCwd(sessions, "").length, 2);
  assert.equal(filterSessionsByCwd(sessions, undefined).length, 2);
  // 目标 cwd 为空且 strictCwd → 仍不过滤（没有范围可收敛）
  assert.equal(filterSessionsByCwd(sessions, "", { strictCwd: true }).length, 2);
  // 会话 cwd 为空串 → 视为「无 cwd 信息」：默认保留，strict 下排除
  assert.ok(sessionInCwd({ cwd: "" }, "D:/work/proj"));
  assert.ok(!sessionInCwd({ cwd: "" }, "D:/work/proj", { strictCwd: true }));
  assert.ok(sessionInCwd({}, "D:/work/proj"));
  assert.ok(!sessionInCwd({}, "D:/work/proj", { strictCwd: true }));
  // 目标 cwd 为空 → sessionInCwd 一律 true
  assert.ok(sessionInCwd({ cwd: "D:/x" }, ""));
});

test("⑥ collectReconcileInputScoped：只统计当前 cwd 的会话", () => {
  const dir = makeTempDir();
  try {
    makeScopeFixture(dir, "D:\\work\\proj");
    const collected = collectReconcileInputScoped(dir, { cwd: "d:/work/proj" });
    const ids = collected.index.sessions.map((session) => session.sessionId);
    assert.ok(ids.includes("same"), ids.join(","));
    assert.ok(!ids.includes("other"), ids.join(","));
    // 无 cwd 的老会话默认保留
    assert.ok(ids.includes("legacy"), ids.join(","));
    // 过滤后的总额只含当前 cwd + 老会话
    const total = reconcileTotal(collected.sessions);
    assert.ok(Math.abs(total - 1.1) < 1e-9, `总额应为 1.10，实际 ${total}`);
    // 严格模式下老会话被排除
    const strict = collectReconcileInputScoped(dir, { cwd: "d:/work/proj", strictCwd: true });
    assert.deepEqual(strict.index.sessions.map((session) => session.sessionId), ["same"]);
    assert.ok(Math.abs(reconcileTotal(strict.sessions) - 0.1) < 1e-9);
    // files 也只含被保留的会话文件
    assert.equal(strict.files.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑥b collectReconcileInputScoped：同一 cwd 的子会话保留且不双算", () => {
  const dir = makeTempDir();
  try {
    const parentName = "2026-12-10T11-12-03-676Z_parent.jsonl";
    const parentFile = path.join(dir, parentName);
    writeJsonl(parentFile, [
      headerLine("parent", "D:/work/proj"),
      messageLine("m-main", 0.1),
      JSON.stringify({
        type: "usage",
        id: "u-agg-child",
        kind: "subagent",
        provider: "anthropic",
        model: "claude-test",
        usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 },
        cost: {
          input: 0.15,
          output: 0.15,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.3,
          totalFromProvider: false,
        },
      }),
    ]);
    const stem = parentName.replace(/\.jsonl$/, "");
    const childFile = path.join(dir, stem, "child", "run-0", "session.jsonl");
    writeJsonl(childFile, [headerLine("child", "D:/work/proj"), messageLine("m-child", 0.3)]);

    const collected = collectReconcileInputScoped(dir, { cwd: "D:/work/proj" });
    const ids = collected.index.sessions.map((session) => session.sessionId);
    assert.deepEqual(ids.sort(), ["child", "parent"]);
    // 父 0.10 + 父里的聚合子代理 0.30 = 0.40（子会话明细被剔除，不双算）
    assert.ok(Math.abs(reconcileTotal(collected.sessions) - 0.4) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑦ 既有 collectReconcileInput 行为不变（默认不过滤，向后兼容）", () => {
  const dir = makeTempDir();
  try {
    makeScopeFixture(dir, "D:/work/proj");
    const collected = collectReconcileInput(dir);
    const ids = collected.index.sessions.map((session) => session.sessionId);
    assert.equal(ids.length, 3, ids.join(","));
    // 既有总额口径不变：0.10 + 5.00 + 1.00 = 6.10
    assert.ok(Math.abs(reconcileTotal(collected.sessions) - 6.1) < 1e-9);
    // 不传 cwd 的 scoped 版本 = 既有行为
    const scoped = collectReconcileInputScoped(dir);
    assert.equal(scoped.index.sessions.length, 3);
    assert.ok(Math.abs(reconcileTotal(scoped.sessions) - 6.1) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑧ 命令层接线：`/reconcile` 只统计当前 cwd 的会话（真机 P0 回归）", () => {
  const dir = makeTempDir();
  try {
    // 会话目录里有三个项目：当前项目 $0.10、别的项目 $5.00、无 cwd 的老会话 $1.00。
    makeScopeFixture(dir, "D:/work/proj");
    const text = runReconcileCommand({
      cwd: "D:/work/proj",
      env: { PI_SPENDSCOPE_SESSIONS_DIR: dir, PI_SPENDSCOPE_FOOTER_TOTAL: "0.1" },
      ui: { notify: () => {} },
    });
    // 别的项目的 $5.00 不得计入本项目总额（否则就是真机上的 $10.61 误报）。
    assert.ok(!text.includes("$5"), text);
    // 文案要写明范围，避免用户误解总额口径。
    assert.ok(text.includes("范围：仅统计当前目录的会话"), text);
    // 总额 = 当前项目 $0.10 + 无 cwd 的老会话 $1.00（默认保留，不静默丢数据）
    assert.ok(text.includes("插件总额：$1.10"), text);
    assert.ok(!text.includes("$5"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
