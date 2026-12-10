/**
 * 集成接线测试（T-024）：index.ts 把 7 个命令与 3 个钩子真正接到宿主 API 上。
 *
 * 只用本地假宿主（不联网、不调真实模型）：
 * - 注册面：命令名集合、钩子名集合、命令 id 唯一（与状态栏/widget key 共用命名空间）。
 * - 数据流面：before_provider_request 喂进去两次请求体后，`/capture` 回执能显示分叉偏移。
 * - 落盘面：`/export` 在临时目录写出三份文件（仓库目录不产生任何文件）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import piSpendscope from "../index.ts";

interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
}

/** 假宿主：收集注册的命令与钩子。 */
function createFakePi() {
  const commands = new Map<string, RegisteredCommand>();
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      hooks.set(name, handler);
    },
    registerCommand(name: string, options: RegisteredCommand) {
      commands.set(name, options);
    },
  };
  piSpendscope(pi as never);
  return { commands, hooks };
}

/** 假会话上下文：状态栏 / notify 全部记录下来。 */
function createFakeCtx(cwd: string) {
  const statuses = new Map<string, string | undefined>();
  const notices: { message: string; type?: string }[] = [];
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "sess-integration" },
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
      },
      notify: (message: string, type?: string) => {
        notices.push({ message, type });
      },
    },
  };
  return { ctx, statuses, notices };
}

test("index.ts 注册 7 个命令与 3 个钩子", () => {
  const { commands, hooks } = createFakePi();
  assert.deepEqual(
    [...commands.keys()].sort(),
    ["budget", "capture", "export", "reconcile", "spend", "verify", "waste"],
  );
  assert.deepEqual(
    [...hooks.keys()].sort(),
    ["before_provider_request", "message_end", "session_compact"],
  );
});

test("命令 id 不与状态栏 / widget key 冲突", () => {
  const { commands } = createFakePi();
  assert.equal(commands.has("pi-spendscope"), false);
  assert.equal(commands.has("pi-spendscope-waste"), false);
});

test("before_provider_request 喂两次请求体后 /capture 显示分叉偏移（hash 模式无明文）", async () => {
  const { commands, hooks } = createFakePi();
  const dir = mkdtempSync(join(tmpdir(), "spendscope-int-"));
  try {
    const { ctx, notices } = createFakeCtx(dir);
    const before = hooks.get("before_provider_request");
    assert.ok(before);

    const base = { model: "test-model", messages: [{ role: "user", content: "hello" }] };
    await before({ type: "before_provider_request", payload: { ...base, ts: "2026-01-01T00:00:00Z" } }, ctx);
    await before({ type: "before_provider_request", payload: { ...base, ts: "2026-01-01T00:00:01Z" } }, ctx);

    const capture = commands.get("capture");
    assert.ok(capture);
    await capture.handler("", ctx);

    const text = notices.map((n) => n.message).join("\n");
    assert.match(text, /分叉偏移/);
    assert.match(text, /timestamp/);
    // hash 模式不得回显请求原文
    assert.equal(text.includes("hello"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/export 在临时目录写出 md / csv / html 三份文件", async () => {
  const { commands } = createFakePi();
  const dir = mkdtempSync(join(tmpdir(), "spendscope-export-"));
  try {
    const { ctx } = createFakeCtx(dir);
    const exportCmd = commands.get("export");
    assert.ok(exportCmd);
    await exportCmd.handler("", ctx);

    const outDir = join(dir, ".pi", "spendscope", "exports");
    assert.ok(existsSync(join(outDir, "spendscope-report.md")));
    assert.ok(existsSync(join(outDir, "spendscope-report.csv")));
    assert.ok(existsSync(join(outDir, "spendscope-report.html")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/verify 无参数时列出候选 id，不抛错", async () => {
  const { commands } = createFakePi();
  const dir = mkdtempSync(join(tmpdir(), "spendscope-verify-"));
  try {
    const { ctx, notices } = createFakeCtx(dir);
    const verify = commands.get("verify");
    assert.ok(verify);
    await verify.handler("", ctx);
    const text = notices.map((n) => n.message).join("\n");
    assert.ok(text.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
