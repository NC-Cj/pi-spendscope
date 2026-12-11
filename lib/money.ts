/**
 * 金额格式化 —— 自适应精度（纯函数，零依赖）。
 *
 * 【为什么需要这个模块】真机实测缺陷 P0-2：`lib/spend.ts` 的 `formatUsd` 固定两位小数，
 * 独立目录里真实花费只有 $0.0042（4 次调用），于是 `/spend`、`/budget`、`/waste`、
 * `/export` 的金额**全部显示 $0.00**；更严重的是 `/reconcile`：插件总额与 Pi footer 值
 * 都被舍入成 $0.00，看上去「一致（容差 $0.01 内）」——这是**假一致**
 * （容差 $0.01 比单会话金额还大 2 倍）。
 *
 * 【规则】按金额量级自适应小数位，小额不再被舍成 0：
 * - `|x| >= 0.01` → 2 位（常规金额，可读性优先）
 * - `|x| >= 0.0001` → 4 位
 * - `0 < |x| < 0.0001` → 6 位
 * - `x === 0` → `$0.00`（零就是零，不写成 `$0.000000`）
 *
 * 本模块只做字符串格式化，不做任何 IO；
 * 非有限数值（NaN / Infinity）按 0 处理（与 `lib/spend.ts` 的 `formatUsd` 一致）。
 */

/** 零金额的展示文本（零就是零，不补零成 `$0.000000`）。 */
export const ZERO_USD_TEXT = "$0.00";

/**
 * 按金额量级选小数位数。
 *
 * 纯函数：非有限数值按 0 处理；只取绝对值（负数的小数位与正数相同）。
 */
export function usdDecimalsFor(amount: number): number {
  const value = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  const abs = Math.abs(value);
  if (abs === 0) return 2;
  if (abs >= 0.01) return 2;
  if (abs >= 0.0001) return 4;
  return 6;
}

/**
 * 金额 → 自适应精度的美元文本（带 `$`，如 `$0.0042`）。
 *
 * 用途：命令层文案与报告（md / html）里的金额。
 * 负数前缀 `-`（与 `lib/spend.ts` 的 `formatUsd` 同一写法：`-` 在 `$` 之前）。
 */
export function formatUsdAdaptive(amount: number): string {
  const value = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(usdDecimalsFor(value))}`;
}

/**
 * 金额 → **纯数字**文本（不带货币符号），小数位**至少** `minDecimals` 位（默认 4）。
 *
 * 用途：CSV / 机器可读场景。
 * 为什么不带 `$`：CSV 的金额列要能被 `split(",")` 之后直接 `Number()` 解析，
 * 带货币符号会破坏机器可读性（这与 `lib/report.ts` 原 `formatAmountPlain` 的口径一致）。
 * 为什么至少 4 位：小额（$0.0042）在两位小数下会被舍成 0.00，
 * CSV 是给人复核与二次计算用的，**不允许把信息舍掉**。
 * 小于 0.0001 的金额会用到 6 位（与 {@link usdDecimalsFor} 的规则一致）。
 */
export function formatUsdPrecise(amount: number, minDecimals = 4): string {
  const value = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  const floor =
    typeof minDecimals === "number" && Number.isFinite(minDecimals)
      ? Math.max(0, Math.floor(minDecimals))
      : 4;
  const decimals = Math.max(floor, usdDecimalsFor(value));
  return value.toFixed(decimals);
}
