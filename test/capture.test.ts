/**
 * T-017 `/capture` 命令自检：模式切换 / 默认 hash / full 明示提示 / 非法参数 /
 * 分叉上下文展示（hash 不出明文，full 出片段并标注）。
 * 运行：node --test test/capture.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CAPTURE_COMMAND_DESCRIPTION,
  CAPTURE_COMMAND_NAME,
  CAPTURE_MODE_VALUES,
  RecentPayloadBuffer,
  createCaptureState,
  getCaptureMode,
  getSharedCaptureState,
  parseCaptureMode,
  renderCaptureModeText,
  renderDivergenceContext,
  renderInvalidCaptureModeText,
  resetSharedCaptureState,
  resolveCaptureCommand,
  resolveCapturePayloads,
  runCaptureCommand,
  setCaptureMode,
  type CaptureState,
} from "../commands/capture.ts";
import { CAPTURE_MODE_ENV } from "../lib/prefix.ts";

/** 请求体里的「明文」标记：任何模式下都不应出现在 hash 的输出里。 */
const SECRET = "SUPER_SECRET_PROMPT_TEXT";

/** 两条仅时间戳不同的请求（分叉点落在时间戳 → 易变内容）。 */
const PREV_PAYLOAD = {
  model: "test-model",
  messages: [{ role: "user", content: SECRET }],
  ts: "2026-12-10T10:00:00Z",
};
const CURR_PAYLOAD = {
  model: "test-model",
  messages: [{ role: "user", content: SECRET }],
  ts: "2026-12-10T10:00:05Z",
};

test("命令常量：名字为 capture，描述含可用模式", () => {
  assert.equal(CAPTURE_COMMAND_NAME, "capture");
  assert.ok(CAPTURE_COMMAND_DESCRIPTION.length > 0);
  for (const mode of ["off", "hash", "full"]) {
    assert.ok(CAPTURE_MODE_VALUES.includes(mode), `可用模式缺少 ${mode}`);
  }
});

test("/capture hash|full|off 分别切换成功，回执含模式名与对应说明", () => {
  for (const mode of ["hash", "full", "off"] as const) {
    const state = createCaptureState({ env: {} });
    const result = resolveCaptureCommand({ args: mode, state });

    assert.equal(result.ok, true, `${mode} 切换失败`);
    assert.equal(result.mode, mode);
    assert.equal(getCaptureMode(state), mode, `${mode} 切换后状态不符`);
    assert.ok(result.text.includes(mode), `回执缺少模式名 ${mode}：${result.text}`);
    assert.ok(result.text.includes("已切换"), `回执缺少切换字样：${result.text}`);
  }
});

test("full 模式回执明示「将保留请求体片段」，hash 模式说明只存指纹", () => {
  const state = createCaptureState({ env: {} });
  const full = resolveCaptureCommand({ args: "full", state });
  assert.ok(
    full.text.includes("将保留请求体片段"),
    `full 回执未明示「将保留请求体片段」：${full.text}`,
  );

  const hash = resolveCaptureCommand({ args: "hash", state });
  assert.ok(hash.text.includes("只存指纹"), `hash 回执未说明只存指纹：${hash.text}`);

  const off = resolveCaptureCommand({ args: "off", state });
  assert.ok(off.text.includes("不捕获"), `off 回执未说明不捕获：${off.text}`);
});

test("模式说明文案本身满足安全口径（full 明示保留片段）", () => {
  assert.ok(renderCaptureModeText("full").includes("将保留请求体片段"));
  assert.ok(renderCaptureModeText("hash").includes("只存指纹"));
  assert.ok(renderCaptureModeText("off").includes("不捕获"));
});

test("默认状态为 hash；不指定模式时保持 hash 不变", () => {
  const state = createCaptureState({ env: {} });
  assert.equal(getCaptureMode(state), "hash", "默认捕获模式必须是 hash");

  const result = resolveCaptureCommand({ args: "", state });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "hash");
  assert.equal(getCaptureMode(state), "hash", "未指定模式时不应改动模式");
  assert.ok(result.text.includes("hash"), result.text);
});

test("非法模式参数给出友好报错，不抛错也不改模式", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({ args: "明文", state });

  assert.equal(result.ok, false);
  assert.equal(result.mode, "hash", "非法参数不得改动模式");
  assert.equal(getCaptureMode(state), "hash");
  assert.ok(result.text.includes("未知捕获模式"), result.text);
  for (const mode of ["off", "hash", "full"]) {
    assert.ok(result.text.includes(mode), `报错文案未列出 ${mode}：${result.text}`);
  }
  // 报错文案本身可用（列出可用模式），且不崩
  const invalidText = renderInvalidCaptureModeText("明文");
  assert.ok(invalidText.includes("可用模式"), invalidText);
  assert.ok(invalidText.includes("full"), invalidText);
});

test("模式解析：大小写与空白不敏感，非法值返回 undefined", () => {
  assert.equal(parseCaptureMode("hash"), "hash");
  assert.equal(parseCaptureMode(" FULL "), "full");
  assert.equal(parseCaptureMode("Off"), "off");
  assert.equal(parseCaptureMode("plain"), undefined);
  assert.equal(parseCaptureMode(""), undefined);
});

test("模式持久化：写入 PI_SPENDSCOPE_CAPTURE，重建状态时读回", () => {
  const env: Record<string, string | undefined> = {};
  const state = createCaptureState({ env });
  assert.equal(getCaptureMode(state), "hash");

  setCaptureMode(state, "full", { persist: env });
  assert.equal(env[CAPTURE_MODE_ENV], "full");
  assert.equal(getCaptureMode(createCaptureState({ env })), "full");
});

test("持久化失败不报错（只读环境对象），内存态仍然生效", () => {
  const frozen = Object.freeze({} as Record<string, string | undefined>);
  const state = createCaptureState({ env: {} });
  assert.doesNotThrow(() => setCaptureMode(state, "full", { persist: frozen }));
  assert.equal(getCaptureMode(state), "full");
});

test("分叉上下文：hash 模式只给偏移与易变原因，不含任何明文", () => {
  const text = renderDivergenceContext(PREV_PAYLOAD, CURR_PAYLOAD, { mode: "hash" });
  assert.ok(text.includes("分叉偏移"), text);
  assert.ok(text.includes("易变内容"), text);
  assert.ok(text.includes("timestamp"), `未指出易变原因 timestamp：${text}`);
  assert.ok(!text.includes(SECRET), `hash 模式输出了明文片段：${text}`);
});

test("分叉上下文：full 模式才显示归一化片段并标注 containsPlaintext", () => {
  const text = renderDivergenceContext(PREV_PAYLOAD, CURR_PAYLOAD, { mode: "full" });
  assert.ok(text.includes(SECRET), `full 模式未显示片段：${text}`);
  assert.ok(text.includes("containsPlaintext=true"), `full 模式未标注 containsPlaintext：${text}`);
  assert.ok(text.includes("分叉偏移"), text);
});

test("off 模式既不显示片段也不显示明文", () => {
  const text = renderDivergenceContext(PREV_PAYLOAD, CURR_PAYLOAD, { mode: "off" });
  assert.ok(!text.includes(SECRET), `off 模式输出了明文：${text}`);
});

test("命令薄壳：切换后 notify 回执，环境变量落盘", () => {
  const env: Record<string, string | undefined> = {};
  const notified: Array<{ text: string; type?: string }> = [];
  const state: CaptureState = createCaptureState({ env });

  const text = runCaptureCommand({
    args: "full",
    env,
    state,
    ui: { notify: (message: string, type?: string) => notified.push({ text: message, type }) },
  });

  assert.equal(notified.length, 1);
  assert.equal(notified[0].text, text);
  assert.equal(notified[0].type, "info");
  assert.ok(text.includes("将保留请求体片段"), text);
  assert.equal(env[CAPTURE_MODE_ENV], "full");
});

test("命令薄壳：非法参数 notify 为 warning 且不崩", () => {
  const env: Record<string, string | undefined> = {};
  const notified: Array<{ text: string; type?: string }> = [];
  const state = createCaptureState({ env });

  const text = runCaptureCommand({
    args: "wat",
    env,
    state,
    ui: { notify: (message: string, type?: string) => notified.push({ text: message, type }) },
  });

  assert.equal(notified.length, 1);
  assert.equal(notified[0].type, "warning");
  assert.ok(text.includes("未知捕获模式"), text);
  assert.equal(getCaptureMode(state), "hash");
  assert.equal(env[CAPTURE_MODE_ENV], undefined, "非法参数不应写环境变量");
});

test("命令薄壳：无参数时保持 hash 并回报当前模式", () => {
  const env: Record<string, string | undefined> = {};
  const state = createCaptureState({ env });

  const text = runCaptureCommand({ args: "", env, state, ui: {} });

  assert.ok(text.includes("hash"), text);
  assert.equal(getCaptureMode(state), "hash");
  assert.equal(env[CAPTURE_MODE_ENV], undefined);
});

test("共享状态：进程内多次调用复用同一状态，可重置", () => {
  resetSharedCaptureState();
  const env: Record<string, string | undefined> = {};
  const shared = getSharedCaptureState(env);
  assert.equal(getCaptureMode(shared), "hash");
  setCaptureMode(shared, "off", { persist: env });
  assert.equal(getCaptureMode(getSharedCaptureState(env)), "off");
  resetSharedCaptureState();
  assert.equal(getCaptureMode(getSharedCaptureState({})), "hash");
});

/* ------------------------------------------------------------------ *
 * T-020：命令层接受前后 payload（接线契约）
 * ------------------------------------------------------------------ */

test("命令层注入前后 payload：回执含分叉偏移与 timestamp 易变原因", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    prevPayload: PREV_PAYLOAD,
    currPayload: CURR_PAYLOAD,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.includes("分叉偏移"), `回执缺少分叉偏移：${result.text}`);
  assert.ok(result.text.includes("字节"), `回执缺少偏移字节数：${result.text}`);
  assert.ok(result.text.includes("timestamp"), `回执缺少易变原因 timestamp：${result.text}`);
});

test("命令层 hash 模式回执不含任何明文片段", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    prevPayload: PREV_PAYLOAD,
    currPayload: CURR_PAYLOAD,
  });

  assert.ok(!result.text.includes(SECRET), `hash 模式回执泄露明文：${result.text}`);
  assert.ok(result.text.includes("hash 模式不显示"), `hash 模式未说明不显示片段：${result.text}`);
});

test("命令层 full 模式回执含归一化片段并标注 containsPlaintext", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "full",
    state,
    prevPayload: PREV_PAYLOAD,
    currPayload: CURR_PAYLOAD,
  });

  assert.ok(result.text.includes(SECRET), `full 模式回执未显示片段：${result.text}`);
  assert.ok(
    result.text.includes("containsPlaintext=true"),
    `full 模式回执未标注 containsPlaintext：${result.text}`,
  );
});

test("命令层未注入 payload：不报错、不出现分叉上下文", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({ args: "hash", state });

  assert.equal(result.ok, true);
  assert.ok(!result.text.includes("分叉上下文"), `未注入 payload 却出现了分叉上下文：${result.text}`);
  assert.ok(!result.text.includes(SECRET), result.text);
});

test("命令层只注入一侧 payload：说明缺少对照，不给偏移也不给明文", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    currPayload: CURR_PAYLOAD,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.includes("未注入前一次请求 payload"), result.text);
  assert.ok(!result.text.includes("分叉偏移"), `缺一侧时不应给偏移：${result.text}`);
  assert.ok(!result.text.includes(SECRET), result.text);
});

test("命令层无参数（查看模式）同样能显示分叉上下文", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "",
    state,
    prevPayload: PREV_PAYLOAD,
    currPayload: CURR_PAYLOAD,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.includes("分叉偏移"), `查看模式回执缺少分叉偏移：${result.text}`);
  assert.ok(result.text.includes("timestamp"), result.text);
  assert.ok(!result.text.includes(SECRET), result.text);
});

test("接线层惰性注入 payloadSource：回执按当前时刻取到的 payload 渲染", () => {
  const state = createCaptureState({ env: {} });
  let calls = 0;
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    payloadSource: () => {
      calls += 1;
      return { prev: PREV_PAYLOAD, curr: CURR_PAYLOAD };
    },
  });

  assert.equal(calls, 1, "payloadSource 应在回执时求值一次");
  assert.ok(result.text.includes("分叉偏移"), result.text);
  assert.ok(result.text.includes("timestamp"), result.text);
  assert.ok(!result.text.includes(SECRET), result.text);
});

test("payloadSource 抛错时不崩，按无 payload 处理", () => {
  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    payloadSource: () => {
      throw new Error("boom");
    },
  });

  assert.equal(result.ok, true);
  assert.ok(!result.text.includes("分叉上下文"), result.text);
});

test("命令薄壳：ctx.payloadSource 透传到回执（notify 同步）", () => {
  const env: Record<string, string | undefined> = {};
  const notified: Array<{ text: string; type?: string }> = [];
  const state = createCaptureState({ env });

  const text = runCaptureCommand({
    args: "hash",
    env,
    state,
    payloadSource: () => ({ prev: PREV_PAYLOAD, curr: CURR_PAYLOAD }),
    ui: { notify: (message: string, type?: string) => notified.push({ text: message, type }) },
  });

  assert.equal(notified.length, 1);
  assert.equal(notified[0].text, text);
  assert.ok(text.includes("分叉偏移"), text);
  assert.ok(text.includes("timestamp"), text);
  assert.ok(!text.includes(SECRET), text);
});

test("resolveCapturePayloads：静态对子 / 惰性 getter / 抛错 / 回落优先级", () => {
  assert.deepEqual(resolveCapturePayloads({ prev: 1, curr: 2 }), { prev: 1, curr: 2 });
  assert.deepEqual(resolveCapturePayloads(() => ({ prev: 3, curr: 4 })), { prev: 3, curr: 4 });
  assert.deepEqual(resolveCapturePayloads(undefined), {});
  assert.deepEqual(resolveCapturePayloads(() => undefined), {});
  assert.deepEqual(resolveCapturePayloads(() => { throw new Error("x"); }), {});

  // source 里缺的字段回落到 fallback。
  assert.deepEqual(
    resolveCapturePayloads({ curr: 2 }, { prev: 1, curr: 9 }),
    { prev: 1, curr: 2 },
  );
});

test("RecentPayloadBuffer：只保留最近两次 payload", () => {
  const buffer = new RecentPayloadBuffer({ mode: () => "hash" });
  assert.equal(buffer.hasPair(), false);

  buffer.push({ n: 1 });
  assert.equal(buffer.hasPair(), false);
  assert.deepEqual(buffer.recent(), { curr: { n: 1 } });

  buffer.push({ n: 2 });
  assert.equal(buffer.hasPair(), true);
  assert.deepEqual(buffer.recent(), { prev: { n: 1 }, curr: { n: 2 } });

  buffer.push({ n: 3 });
  assert.deepEqual(buffer.recent(), { prev: { n: 2 }, curr: { n: 3 } });

  buffer.clear();
  assert.equal(buffer.hasPair(), false);
  assert.deepEqual(buffer.recent(), {});
});

test("RecentPayloadBuffer：off 模式不留存任何 payload", () => {
  const buffer = new RecentPayloadBuffer({ mode: () => "off" });
  buffer.push({ n: 1 });
  buffer.push({ n: 2 });
  assert.equal(buffer.hasPair(), false);
  assert.deepEqual(buffer.recent(), {});
});

test("RecentPayloadBuffer + payloadSource：接线后 /capture 能显示分叉上下文", () => {
  const buffer = new RecentPayloadBuffer({ mode: () => "hash" });
  buffer.push(PREV_PAYLOAD);
  buffer.push(CURR_PAYLOAD);

  const state = createCaptureState({ env: {} });
  const result = resolveCaptureCommand({
    args: "hash",
    state,
    payloadSource: () => buffer.recent(),
  });

  assert.ok(result.text.includes("分叉偏移"), result.text);
  assert.ok(result.text.includes("timestamp"), result.text);
  assert.ok(!result.text.includes(SECRET), result.text);
});
