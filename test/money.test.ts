/**
 * T-026 金额自适应精度自检（`lib/money.ts`）。
 *
 * 运行：node --test test/money.test.ts
 *
 * 【为什么有这份测试】真机实测 P0-2：固定两位小数的 `formatUsd` 让 $0.0042 的真实账本
 * 在 `/spend`、`/budget`、`/waste`、`/export`、`/reconcile` 里全显示 $0.00，
 * `/reconcile` 还会因为两边都被舍成 0.00 而误判「一致」（假一致）。
 * 这里把「按量级自适应」的行为钉死：零仍是 $0.00，小额不再被舍没。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatUsdAdaptive, formatUsdPrecise, usdDecimalsFor } from "../lib/money.ts";

test("零仍是 $0.00（不补零成 $0.000000）", () => {
  assert.equal(formatUsdAdaptive(0), "$0.00");
  assert.equal(formatUsdAdaptive(-0), "$0.00");
  assert.equal(usdDecimalsFor(0), 2);
});

test("≥ $0.01 用两位小数（可读性优先）", () => {
  assert.equal(formatUsdAdaptive(0.01), "$0.01");
  assert.equal(formatUsdAdaptive(0.5), "$0.50");
  assert.equal(formatUsdAdaptive(1), "$1.00");
  assert.equal(formatUsdAdaptive(12.345), "$12.35");
  assert.equal(usdDecimalsFor(0.01), 2);
  assert.equal(usdDecimalsFor(12.345), 2);
});

test("≥ $0.0001 用四位小数（小额不被舍成 0.00）", () => {
  assert.equal(formatUsdAdaptive(0.0001), "$0.0001");
  assert.equal(formatUsdAdaptive(0.0042), "$0.0042");
  // 0.009999 < 0.01 → 四位小数（$0.0100），不再显示成两位
  assert.equal(formatUsdAdaptive(0.009999), "$0.0100");
  assert.equal(usdDecimalsFor(0.0001), 4);
  assert.equal(usdDecimalsFor(0.009999), 4);
});

test("< $0.0001 用六位小数", () => {
  assert.equal(formatUsdAdaptive(0.00004), "$0.000040");
  // 比六位更小的金额只能显示为 0.000000（数值已低于显示精度）
  assert.equal(formatUsdAdaptive(0.0000001), "$0.000000");
  assert.equal(usdDecimalsFor(0.00004), 6);
  assert.equal(usdDecimalsFor(0.0000001), 6);
});

test("负数带 `-`（与 formatUsd 的写法一致：- 在 $ 之前）", () => {
  assert.equal(formatUsdAdaptive(-0.5), "-$0.50");
  assert.equal(formatUsdAdaptive(-0.0042), "-$0.0042");
  assert.equal(formatUsdAdaptive(-12.345), "-$12.35");
  assert.equal(usdDecimalsFor(-0.0042), 4);
});

test("非有限数按 0 处理（与 formatUsd 一致）", () => {
  assert.equal(formatUsdAdaptive(Number.NaN), "$0.00");
  assert.equal(formatUsdAdaptive(Number.POSITIVE_INFINITY), "$0.00");
  assert.equal(formatUsdAdaptive(Number.NEGATIVE_INFINITY), "$0.00");
  assert.equal(usdDecimalsFor(Number.NaN), 2);
});

test("formatUsdPrecise：纯数字、至少 minDecimals 位小数（CSV / 机器可读）", () => {
  // 不带货币符号：CSV 金额列要能被直接 Number() 解析
  assert.equal(formatUsdPrecise(1.23), "1.2300");
  assert.equal(formatUsdPrecise(0.12), "0.1200");
  assert.equal(formatUsdPrecise(0.1), "0.1000");
  assert.equal(formatUsdPrecise(0), "0.0000");
  // 小额保留四位，不被舍没
  assert.equal(formatUsdPrecise(0.0042), "0.0042");
  assert.equal(formatUsdPrecise(0.0000001), "0.000000");
  // 负数
  assert.equal(formatUsdPrecise(-1.5), "-1.5000");
  // 非有限数按 0 处理
  assert.equal(formatUsdPrecise(Number.NaN), "0.0000");
  assert.equal(formatUsdPrecise(Number.POSITIVE_INFINITY), "0.0000");
  // minDecimals 可调（给需要更多位的场景留口子）
  assert.equal(formatUsdPrecise(1.5, 6), "1.500000");
  assert.equal(formatUsdPrecise(1.5, 0), "1.50");
});

test("回归：真机 P0 的 $0.0042 不再显示成 $0.00", () => {
  // 真机独立目录实测：4 次调用共 $0.0042
  assert.equal(formatUsdAdaptive(0.0042), "$0.0042");
  assert.notEqual(formatUsdAdaptive(0.0042), "$0.00");
});
