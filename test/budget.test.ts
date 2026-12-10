/**
 * T-011 预算护栏自检：80%/100% 阈值、提醒节流、默认不阻断。
 * 运行：node --test test/budget.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_WARN_RATIO,
  budgetNotifyType,
  createBudgetState,
  dailyBudgetKey,
  evaluateAndUpdateBudget,
  evaluateBudget,
  formatBudgetReport,
  monthlyBudgetKey,
  notificationKey,
  updateBudgetState,
  type BudgetState,
} from "../lib/budget.ts";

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
