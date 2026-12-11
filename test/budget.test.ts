/**
 * T-011 预算护栏自检：80%/100% 阈值、提醒节流、默认不阻断。
 * T-022 增量：月度外推（外推倍数）+ enforce 显式开关（二次确认）。
 * 运行：node --test test/budget.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BUDGET_ENFORCE_ENV,
  DEFAULT_WARN_RATIO,
  PROJECTION_INSUFFICIENT_TEXT,
  budgetNotifyType,
  buildEnforceNotice,
  createBudgetState,
  dailyBudgetKey,
  evaluateAndUpdateBudget,
  evaluateBudget,
  formatBudgetReport,
  isEnforceEnabledInEnv,
  monthlyBudgetKey,
  notificationKey,
  parseEnforceToggle,
  projectMonthlySpend,
  updateBudgetState,
  type BudgetState,
} from "../lib/budget.ts";
import {
  collectBudgetReport,
  isBudgetEnforceEnabled,
  parseBudgetCommandArgs,
  resetBudgetEnforceState,
  resetBudgetNotifyState,
  runBudgetCommand,
} from "../commands/budget.ts";
import { createSpendEvent, type SpendEvent } from "../lib/ledger.ts";

/** 固定日期：本地时区 2026-12-11 中午（用于预算键断言）。 */
const DAY = new Date(2026, 11, 11, 12, 0, 0);

/** 每日预算键。 */
const KEY = dailyBudgetKey(DAY);

/** 评估并顺带更新节流状态（模拟真实调用顺序）。 */
function evaluateWithState(
  spentUsd: number,
  limitUsd: number,
  state: BudgetState | undefined,
  budgetKey: string = KEY,
) {
  const { evaluation, state: next } = evaluateAndUpdateBudget(
    { spentUsd, limitUsd, budgetKey },
    state,
  );
  return { evaluation, state: next };
}

test("阈值边界：恰好 80% 触发提醒，79% 不触发", () => {
  const at80 = evaluateBudget({ spentUsd: 40, limitUsd: 50, budgetKey: KEY });
  assert.equal(at80.level, "warn");
  assert.equal(at80.shouldNotify, true);
  assert.ok(Math.abs(at80.ratio - 0.8) < 1e-9, `ratio 应为 0.8，实际 ${at80.ratio}`);

  const below = evaluateBudget({ spentUsd: 39.5, limitUsd: 50, budgetKey: KEY });
  assert.equal(below.level, "ok");
  assert.equal(below.shouldNotify, false);
  assert.ok(Math.abs(below.ratio - 0.79) < 1e-9, `ratio 应为 0.79，实际 ${below.ratio}`);
  assert.equal(below.remainingUsd, 10.5);
});

test("连续 10 次同样触发只有第一次提醒（同一预算同一档位）", () => {
  let state: BudgetState | undefined = createBudgetState();
  let notified = 0;

  for (let i = 0; i < 10; i += 1) {
    const { evaluation, state: next } = evaluateWithState(40 + i * 0.1, 50, state);
    state = next;
    if (evaluation.shouldNotify) notified += 1;
    assert.equal(evaluation.level, "warn");
  }

  assert.equal(notified, 1, "连续 10 次同样触发只应提醒 1 次");
  assert.equal(state?.lastNotifiedKey, notificationKey(KEY, "warn"));
});

test("默认不阻断请求：无任何阻断 / 取消副作用", () => {
  const evaluation = evaluateBudget({ spentUsd: 60, limitUsd: 50, budgetKey: KEY });

  assert.equal(evaluation.blocking, false);
  assert.equal(evaluation.requiresConfirmation, false);
  assert.equal(evaluation.action, "notify");
  assert.equal(evaluation.shouldNotify, true);

  // 结果里不得出现任何取消 / 中断 / 挂起语义的字段。
  for (const key of ["cancel", "abort", "interrupt", "suspendRequest", "shouldBlock"]) {
    assert.equal(key in evaluation, false, `默认结果不应包含 ${key} 字段`);
  }
  const serialized = JSON.stringify(evaluation);
  assert.equal(serialized.includes("cancel"), false);
  assert.equal(serialized.includes("abort"), false);
  assert.equal(/suspend/.test(serialized), false);

  // 文案必须明确「只提醒，不阻断请求」。
  assert.ok(evaluation.message.includes("只提醒，不阻断请求"), evaluation.message);
});

test("超过 100% 升级为 exceeded，并仍然只提醒一次", () => {
  let state: BudgetState | undefined = createBudgetState();
  let notified = 0;

  for (let i = 0; i < 10; i += 1) {
    const { evaluation, state: next } = evaluateWithState(60, 50, state);
    state = next;
    if (evaluation.shouldNotify) notified += 1;
    assert.equal(evaluation.level, "exceeded");
    assert.equal(evaluation.remainingUsd, 0);
    assert.equal(evaluation.overspentUsd, 10);
  }

  assert.equal(notified, 1, "超限档位连续 10 次只应提醒 1 次");
  assert.equal(state?.lastNotifiedKey, notificationKey(KEY, "exceeded"));
});

test("档位升级：warn 提醒后升到 exceeded 会再提醒一次（档位不同）", () => {
  const first = evaluateBudget({ spentUsd: 40, limitUsd: 50, budgetKey: KEY });
  assert.equal(first.level, "warn");
  assert.equal(first.shouldNotify, true);

  const state = updateBudgetState(undefined, first);
  const escalated = evaluateBudget({ spentUsd: 55, limitUsd: 50, budgetKey: KEY }, state);
  assert.equal(escalated.level, "exceeded");
  assert.equal(escalated.shouldNotify, true);

  // 升级后同档位再次评估不再提醒。
  const escalatedState = updateBudgetState(state, escalated);
  const again = evaluateBudget({ spentUsd: 56, limitUsd: 50, budgetKey: KEY }, escalatedState);
  assert.equal(again.shouldNotify, false);
});

test("预算 key 变化后允许再次提醒（跨天 / 换 key）", () => {
  const first = evaluateBudget({ spentUsd: 40, limitUsd: 50, budgetKey: KEY });
  assert.equal(first.shouldNotify, true);
  const state = updateBudgetState(undefined, first);

  const nextDay = dailyBudgetKey(new Date(2026, 11, 12, 9, 0, 0));
  assert.notEqual(nextDay, KEY);

  const afterKeyChange = evaluateBudget(
    { spentUsd: 40, limitUsd: 50, budgetKey: nextDay },
    state,
  );
  assert.equal(afterKeyChange.shouldNotify, true, "预算 key 变化后应再次提醒");
  assert.equal(afterKeyChange.notificationKey, notificationKey(nextDay, "warn"));
});

test("未设置预算（额度 <= 0）不提醒也不阻断", () => {
  const evaluation = evaluateBudget({ spentUsd: 12, limitUsd: 0, budgetKey: KEY });
  assert.equal(evaluation.level, "ok");
  assert.equal(evaluation.shouldNotify, false);
  assert.equal(evaluation.ratio, 0);
  assert.equal(evaluation.remainingUsd, 0);
  assert.equal(evaluation.blocking, false);
});

test("enforce 必须显式 opt-in 才可能阻断", () => {
  // 默认路径：即使超限也不阻断。
  const byDefault = evaluateBudget({ spentUsd: 60, limitUsd: 50, budgetKey: KEY });
  assert.equal(byDefault.blocking, false);

  // 显式 enforce + 超限：允许挂起，但需二次确认。
  const enforced = evaluateBudget({
    spentUsd: 60,
    limitUsd: 50,
    budgetKey: KEY,
    enforce: true,
  });
  assert.equal(enforced.blocking, true);
  assert.equal(enforced.requiresConfirmation, true);
  assert.equal(enforced.action, "suspend");

  // enforce 开启但只是 warn 档位：不阻断（docs/04 §3.4：超限才挂起）。
  const warnOnly = evaluateBudget({
    spentUsd: 40,
    limitUsd: 50,
    budgetKey: KEY,
    enforce: true,
  });
  assert.equal(warnOnly.level, "warn");
  assert.equal(warnOnly.blocking, false);
});

test("提醒文案含两位小数与「目录估算」口径标注", () => {
  const evaluation = evaluateBudget({ spentUsd: 40.5, limitUsd: 50, budgetKey: KEY });
  assert.ok(evaluation.message.includes("$40.50"), evaluation.message);
  assert.ok(evaluation.message.includes("$50.00"), evaluation.message);
  assert.ok(evaluation.message.includes("$9.50"), evaluation.message);
  assert.ok(evaluation.message.includes("目录估算"), evaluation.message);
});

test("formatBudgetReport 输出额度 / 已用 / 剩余 / 状态与口径标注", () => {
  const evaluation = evaluateBudget({ spentUsd: 40.5, limitUsd: 50, budgetKey: KEY });
  const report = formatBudgetReport(evaluation, { period: "daily" });

  assert.ok(report.includes("pi-spendscope · 预算"), report);
  assert.ok(report.includes("$50.00"), report);
  assert.ok(report.includes("$40.50"), report);
  assert.ok(report.includes("$9.50"), report);
  assert.ok(report.includes("剩余"), report);
  assert.ok(report.includes("只提醒，不阻断请求"), report);
  assert.ok(report.includes("目录估算"), report);
  assert.ok(report.includes(KEY), report);
});

test("formatBudgetReport 支持外推行", () => {
  const evaluation = evaluateBudget({ spentUsd: 40, limitUsd: 50, budgetKey: KEY });
  const report = formatBudgetReport(evaluation, {
    period: "monthly",
    projectedUsd: 620,
    observedDays: 31,
  });
  assert.ok(report.includes("外推：$620.00"), report);
  assert.ok(report.includes("31 天观测"), report);
  assert.ok(report.includes("本月"), report);
});

test("预算键生成：每日 / 每月", () => {
  assert.equal(dailyBudgetKey(DAY), "day:2026-12-11");
  assert.equal(monthlyBudgetKey(DAY), "month:2026-12");
  assert.equal(notificationKey("day:2026-12-11", "warn"), "day:2026-12-11#warn");
});

test("默认阈值为 80%，notify 类型随档位升级", () => {
  const evaluation = evaluateBudget({ spentUsd: 1, limitUsd: 1 });
  assert.equal(evaluation.warnRatio, DEFAULT_WARN_RATIO);
  assert.equal(budgetNotifyType("ok"), "info");
  assert.equal(budgetNotifyType("warn"), "warning");
  assert.equal(budgetNotifyType("exceeded"), "error");
});

test("updateBudgetState 不修改入参状态", () => {
  const first = evaluateBudget({ spentUsd: 40, limitUsd: 50, budgetKey: KEY });
  const state = createBudgetState();
  const next = updateBudgetState(state, first);

  assert.deepEqual(state, { notifiedKeys: [] });
  assert.equal(next.lastNotifiedKey, notificationKey(KEY, "warn"));
  assert.deepEqual(next.notifiedKeys, [notificationKey(KEY, "warn")]);
});

/* ------------------------------------------------------------------ *
 * T-022：月度外推 + enforce 显式开关
 * ------------------------------------------------------------------ */

/** 本月内的 6 个观测日（本地时间构造，避免时区偏移把事件挪到别的自然日）。 */
function monthEvent(day: number, total: number): SpendEvent {
  return createSpendEvent({
    kind: "usage",
    sessionId: "s-budget",
    messageId: `m-${day}`,
    ts: new Date(2026, 11, day, 12, 0, 0).toISOString(),
    provider: "test-provider",
    model: "test-model",
    cost: { total, totalFromProvider: false },
  });
}

/** 临时工作目录（避免读到仓库里的真实账本）。 */
function tempCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "spendscope-budget-"));
}

/** 往临时账本文件写事件（JSONL）。 */
function writeLedger(cwd: string, events: readonly SpendEvent[]): void {
  const dir = path.join(cwd, ".pi", "spendscope");
  mkdirSync(dir, { recursive: true });
  const body = events.map((event) => JSON.stringify(event)).join("\n");
  writeFileSync(path.join(dir, "ledger.jsonl"), `${body}\n`, "utf-8");
}

/** 收集 ui.notify 调用记录。 */
function notifyRecorder(): {
  notifications: { message: string; type?: string }[];
  notify: (message: string, type?: "info" | "warning" | "error") => void;
} {
  const notifications: { message: string; type?: string }[] = [];
  return {
    notifications,
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notifications.push({ message, type });
    },
  };
}

test("月度外推：6 天观测 → 倍数文本 ×31 based on 6 days observed", () => {
  const projection = projectMonthlySpend({
    observedDailyTotals: [1, 1, 1, 1, 1, 1],
    daysObserved: 6,
    daysInMonth: 31,
  });

  assert.ok(projection, "观测天数足够时应给出外推结果");
  assert.equal(projection.daysObserved, 6);
  assert.equal(projection.dailyAverage, 1);
  assert.equal(projection.multiplier, 31);
  assert.equal(projection.projectedMonthly, 31);
  assert.equal(projection.basisText, "×31 based on 6 days observed");
  assert.ok(projection.basisText.includes("×31 based on 6 days observed"), projection.basisText);
});

test("月度外推：日均按观测总额 / 观测天数计算", () => {
  const projection = projectMonthlySpend({
    observedDailyTotals: [1, 2, 3, 4, 5, 6],
    daysObserved: 6,
    daysInMonth: 31,
  });

  assert.ok(projection);
  assert.equal(projection.dailyAverage, 3.5);
  assert.equal(projection.projectedMonthly, 3.5 * 31);
  assert.equal(projection.basisText, "×31 based on 6 days observed");
});

test("月度外推：观测天数不足则不外推（返回 null）", () => {
  assert.equal(projectMonthlySpend({ observedDailyTotals: [], daysObserved: 0 }), null);
  assert.equal(projectMonthlySpend({ observedDailyTotals: [1], daysObserved: -1 }), null);
  assert.equal(projectMonthlySpend({ observedDailyTotals: [], daysObserved: 0.5 }), null);
});

test("/budget 显示日均 / 观测天数 / 外推月度金额与倍数", () => {
  const events = [1, 2, 3, 4, 5, 6].map((day) => monthEvent(day, 1));
  const { report } = collectBudgetReport({
    cwd: tempCwd(),
    env: {},
    today: DAY,
    events,
  });

  assert.ok(report.text.includes("日均：$1.00（6 天观测）"), report.text);
  assert.ok(report.text.includes("外推：$31.00（基于 6 天观测）"), report.text);
  assert.ok(report.text.includes("外推倍数：×31 based on 6 days observed"), report.text);

  const monthly = report.periods.find((item) => item.period === "monthly");
  assert.ok(monthly);
  assert.equal(monthly.projection?.daysObserved, 6);
  assert.equal(monthly.projection?.multiplier, 31);
  assert.equal(monthly.spentUsd, 6);
});

test("/budget 观测数据不足时不外推并给出说明", () => {
  const { report } = collectBudgetReport({
    cwd: tempCwd(),
    env: {},
    today: DAY,
    events: [],
  });

  assert.ok(report.text.includes(PROJECTION_INSUFFICIENT_TEXT), report.text);
  assert.ok(!report.text.includes("外推倍数"), report.text);
  assert.equal(report.periods.find((item) => item.period === "monthly")?.projection, null);
});

test("T-026 小额已用不再显示 $0.00（自适应精度）", () => {
  const events = [monthEvent(11, 0.0042)];
  const { report } = collectBudgetReport({
    cwd: tempCwd(),
    env: {},
    today: DAY,
    events,
  });

  assert.ok(report.text.includes("已用：$0.0042"), report.text);
  assert.ok(
    !/已用：\$\d+\.\d{2}(?!\d)/.test(report.text),
    `小额已用不应被显示成 $0.00：${report.text}`,
  );
});

test("/budget enforce on 需二次确认才生效（第一次仍为 false）", () => {
  resetBudgetEnforceState();
  resetBudgetNotifyState();

  const cwd = tempCwd();
  const first = runBudgetCommand({ cwd, env: {}, args: "enforce on" });
  assert.ok(first.includes("请再执行一次 `/budget enforce on` 确认"), first);
  assert.equal(isBudgetEnforceEnabled(), false, "第一次执行不得开启 enforce");

  const second = runBudgetCommand({ cwd, env: {}, args: "enforce on" });
  assert.ok(second.includes("enforce 已开启"), second);
  assert.equal(isBudgetEnforceEnabled(), true, "第二次执行才开启 enforce");

  const third = runBudgetCommand({ cwd, env: {}, args: "enforce off" });
  assert.ok(third.includes("enforce 已关闭"), third);
  assert.equal(isBudgetEnforceEnabled(), false);
});

test("默认 enforce=false：不阻断任何请求", () => {
  resetBudgetEnforceState();
  resetBudgetNotifyState();

  const cwd = tempCwd();
  writeLedger(cwd, [monthEvent(11, 60)]);
  const recorder = notifyRecorder();

  const text = runBudgetCommand({
    cwd,
    env: { PI_SPENDSCOPE_BUDGET_DAILY: "50" },
    today: DAY,
    ui: recorder,
  });

  assert.equal(isBudgetEnforceEnabled(), false);
  assert.ok(text.includes("enforce：未开启"), text);
  assert.ok(!text.includes("本次请求被拦截"), text);
  assert.ok(
    !recorder.notifications.some((item) => item.message.includes("本次请求被拦截")),
    "默认不得出现拦截回执",
  );
});

test("enforce 开启且超限：回执写明「本次请求被拦截」并以 error 提示", () => {
  resetBudgetEnforceState();
  resetBudgetNotifyState();

  const cwd = tempCwd();
  writeLedger(cwd, [monthEvent(11, 60)]);

  // 第一次：只提示二次确认；第二次：真正开启。
  runBudgetCommand({ cwd, env: {}, args: "enforce on" });
  assert.equal(isBudgetEnforceEnabled(), false);
  runBudgetCommand({ cwd, env: {}, args: "enforce on" });
  assert.equal(isBudgetEnforceEnabled(), true);

  const recorder = notifyRecorder();
  const text = runBudgetCommand({
    cwd,
    env: { PI_SPENDSCOPE_BUDGET_DAILY: "50" },
    today: DAY,
    ui: recorder,
  });

  assert.ok(text.includes("本次请求被拦截"), text);
  const errors = recorder.notifications.filter((item) => item.type === "error");
  assert.ok(errors.length >= 1, "超限应发出 error 提示");
  assert.ok(
    errors.some((item) => item.message.includes("本次请求被拦截")),
    "error 提示应包含拦截回执文案",
  );
});

test("环境变量 PI_SPENDSCOPE_BUDGET_ENFORCE=1 视为已开启", () => {
  resetBudgetEnforceState();
  resetBudgetNotifyState();

  const cwd = tempCwd();
  writeLedger(cwd, [monthEvent(11, 60)]);

  const text = runBudgetCommand({
    cwd,
    env: { [BUDGET_ENFORCE_ENV]: "1", PI_SPENDSCOPE_BUDGET_DAILY: "50" },
    today: DAY,
  });

  assert.equal(isBudgetEnforceEnabled(), true);
  assert.ok(text.includes("enforce：已开启"), text);
  assert.ok(text.includes("本次请求被拦截"), text);
});

test("命令层回归：80% 阈值仍只提醒一次", () => {
  resetBudgetEnforceState();
  resetBudgetNotifyState();

  const cwd = tempCwd();
  writeLedger(cwd, [monthEvent(11, 40)]);
  const recorder = notifyRecorder();
  const ctx = {
    cwd,
    env: { PI_SPENDSCOPE_BUDGET_DAILY: "50" },
    today: DAY,
    ui: recorder,
  };

  for (let i = 0; i < 10; i += 1) runBudgetCommand(ctx);

  const warnings = recorder.notifications.filter((item) => item.type === "warning");
  assert.equal(warnings.length, 1, "同一预算同一档位只提醒一次");
});

test("enforce 参数解析与环境变量读取", () => {
  assert.deepEqual(parseEnforceToggle("on"), { action: "on" });
  assert.deepEqual(parseEnforceToggle("OFF"), { action: "off" });
  assert.deepEqual(parseEnforceToggle("1"), { action: "on" });
  assert.deepEqual(parseEnforceToggle(""), { invalid: true });
  assert.deepEqual(parseEnforceToggle("maybe"), { invalid: true });

  assert.equal(isEnforceEnabledInEnv({ [BUDGET_ENFORCE_ENV]: "1" }), true);
  assert.equal(isEnforceEnabledInEnv({ [BUDGET_ENFORCE_ENV]: "true" }), true);
  assert.equal(isEnforceEnabledInEnv({ [BUDGET_ENFORCE_ENV]: "0" }), false);
  assert.equal(isEnforceEnabledInEnv({}), false);
  assert.equal(isEnforceEnabledInEnv(undefined), false);

  assert.deepEqual(parseBudgetCommandArgs("enforce on"), {
    periods: ["daily", "monthly"],
    enforce: "on",
  });
  assert.equal(parseBudgetCommandArgs("enforce foo").enforceInvalid, true);
  assert.deepEqual(parseBudgetCommandArgs("daily"), { periods: ["daily"] });
  assert.deepEqual(parseBudgetCommandArgs(""), { periods: ["daily", "monthly"] });
});

test("enforce 回执：未开启或未超限时不产生回执", () => {
  const exceeded = evaluateBudget({ spentUsd: 60, limitUsd: 50, budgetKey: KEY });
  assert.equal(buildEnforceNotice(exceeded, false).triggered, false);
  assert.equal(buildEnforceNotice(exceeded, false).text, "");

  const notice = buildEnforceNotice(exceeded, true);
  assert.equal(notice.triggered, true);
  assert.ok(notice.text.includes("本次请求被拦截"), notice.text);
  assert.ok(notice.text.includes("已记录超限并提示"), notice.text);

  const under = evaluateBudget({ spentUsd: 10, limitUsd: 50, budgetKey: KEY });
  assert.equal(buildEnforceNotice(under, true).triggered, false);
});
