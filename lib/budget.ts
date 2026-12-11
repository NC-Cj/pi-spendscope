/**
 * 预算护栏 —— 纯函数（阈值判定 + 提醒节流 + 展示文案）。
 *
 * 约定来源：
 * - 阈值与默认行为：docs/04-设计方案.md §3.4「预算护栏（poliora）」
 *   · 50% 静默、80% 提醒一次、100% 提醒（并进入"只报不阻"模式）
 *   · **默认不阻断**；用户显式 opt-in 才可能挂起（需二次确认）
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6 / AGENTS.md
 * - 提醒节流：同一会话同一档位最多提醒一次（避免刷屏）
 *
 * 本文件不依赖 Pi 运行时，也不做任何 IO：日期与预算额度都由调用方注入，
 * 因此可在无 Pi 环境下直接单测。命令 / 钩子接线见 commands/budget.ts 与 index.ts。
 *
 * 【默认不阻断】本模块默认路径**只产出提醒文案**，绝不产出取消 / 中断 / 挂起请求的语义；
 * `enforce` 属于显式 opt-in（见 ASSUMPTIONS），默认 `false`。
 *
 * 【月度外推】`projectMonthlySpend` 是纯函数：按观测窗口的日均外推本月金额，
 * 并打印外推倍数（如 `×31 based on 6 days observed`）；观测天数 < 1 时**不外推**。
 *
 * 【enforce 显式开关】本模块提供 enforce 的**参数解析 / 环境变量读取 / 回执文案**；
 * 开关本身的二次确认状态机在 commands/budget.ts（进程内状态）。
 */
import { COST_BASIS_LABEL, localDayKey } from "./spend.ts";
import { formatUsdAdaptive } from "./money.ts";

/** 金额口径标注（复用 lib/spend.ts，保证全项目同一口径文案）。 */
export { COST_BASIS_LABEL };

/** 预算档位：`ok` 未到阈值 / `warn` 达提醒阈值 / `exceeded` 已超限。 */
export type BudgetLevel = "ok" | "warn" | "exceeded";

/** 预算周期：按日或按月。 */
export type BudgetPeriod = "daily" | "monthly";

/** 提醒阈值（占额度比例）。docs/04 §3.4：80% 提醒、100% 超限。 */
export const DEFAULT_WARN_RATIO = 0.8;

/** 硬上限比例（占额度比例）：达到即 `exceeded`。 */
export const EXCEEDED_RATIO = 1;

/**
 * 预算提醒节流状态（可序列化，便于调用方自行持久化）。
 *
 * `lastNotifiedKey` 是最近一次**已提醒**的通知键；`notifiedKeys` 是已提醒过的全部通知键。
 * 通知键形如 `day:2026-12-11#warn`：**预算键 + 档位**，
 * 因此「同一预算同一档位只提醒一次」，而跨天 / 换 key / 升级到 exceeded 档位都会再次提醒。
 */
export interface BudgetState {
  /** 最近一次已提醒的通知键。 */
  lastNotifiedKey?: string;
  /** 已提醒过的通知键（同一档位只提醒一次）。 */
  notifiedKeys?: string[];
}

/** 空状态（首次评估时用）。 */
export function createBudgetState(): BudgetState {
  return { notifiedKeys: [] };
}

/** 评估入参。 */
export interface BudgetEvaluationOptions {
  /** 已花费金额（USD，目录估算）。 */
  spentUsd: number;
  /** 预算额度（USD）；<= 0 视为「未设置预算」。 */
  limitUsd: number;
  /** 提醒阈值，默认 `0.8`。 */
  warnRatio?: number;
  /** 预算键（如 `day:2026-12-11`）；用于提醒节流，缺省为空串。 */
  budgetKey?: string;
  /** 预算周期（只影响文案），默认 `daily`。 */
  period?: BudgetPeriod;
  /**
   * 是否启用「超限挂起」。**默认 false = 只提醒不阻断**；
   * 只有用户显式 opt-in（`/budget enforce`）才会传 true。
   */
  enforce?: boolean;
}

/** 评估结果。 */
export interface BudgetEvaluation {
  /** 档位。 */
  level: BudgetLevel;
  /** 花费占比（spent / limit）；未设置预算时为 0。 */
  ratio: number;
  /** 剩余额度（USD，不小于 0）。 */
  remainingUsd: number;
  /** 超额金额（USD，未超限为 0）。 */
  overspentUsd: number;
  /** 是否需要提醒（已考虑节流：同一预算同一档位只提醒一次）。 */
  shouldNotify: boolean;
  /** 提醒文案（含金额两位小数与「目录估算」口径）。 */
  message: string;
  /** 预算键。 */
  budgetKey: string;
  /** 通知键：`${budgetKey}#${level}`。 */
  notificationKey: string;
  /** 已花费（USD，目录估算）。 */
  spentUsd: number;
  /** 预算额度（USD）。 */
  limitUsd: number;
  /** 实际生效的提醒阈值。 */
  warnRatio: number;
  /**
   * 是否阻断请求。默认路径恒为 `false`（只提醒不阻断）；
   * 只有 `enforce: true` 且已超限时才可能为 `true`。
   */
  blocking: boolean;
  /** 阻断时是否需要二次确认（默认 false）。 */
  requiresConfirmation: boolean;
  /** 动作语义：`notify` = 只提醒（默认）；`suspend` = 显式 enforce 且超限。 */
  action: "notify" | "suspend";
}

/** 非有限数值按 0 处理，避免展示 NaN / Infinity。 */
function toFiniteNumber(value: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 阈值规整：非有限 / 非正数回落到默认 0.8；> 1 收敛到 1。 */
function normalizeWarnRatio(warnRatio: number | undefined): number {
  if (typeof warnRatio !== "number" || !Number.isFinite(warnRatio) || warnRatio <= 0) {
    return DEFAULT_WARN_RATIO;
  }
  return Math.min(warnRatio, EXCEEDED_RATIO);
}

/** 周期中文标签（文案用）。 */
export function periodLabel(period: BudgetPeriod = "daily"): string {
  return period === "monthly" ? "本月" : "今日";
}

/** 每日预算键：`day:YYYY-MM-DD`（本地时区自然日）。 */
export function dailyBudgetKey(date: Date = new Date()): string {
  return `day:${localDayKey(date)}`;
}

/** 每月预算键：`month:YYYY-MM`（本地时区自然月）。 */
export function monthlyBudgetKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `month:${year}-${month}`;
}

/** 通知键：预算键 + 档位（同一预算同一档位只提醒一次）。 */
export function notificationKey(budgetKey: string, level: BudgetLevel): string {
  return `${budgetKey}#${level}`;
}

/** 该通知键此前是否已提醒过。 */
function hasNotified(state: BudgetState | undefined, key: string): boolean {
  if (!state) return false;
  if (state.lastNotifiedKey === key) return true;
  return Array.isArray(state.notifiedKeys) && state.notifiedKeys.includes(key);
}

/** 百分比文案（整数百分比，避免浮点尾巴：80% / 120%）。 */
function formatPercent(ratio: number): string {
  const percent = Math.round(ratio * 1000) / 10;
  return `${Number(percent.toFixed(1))}%`;
}

/** 档位中文描述。 */
function levelLabel(level: BudgetLevel): string {
  switch (level) {
    case "warn":
      return "已达提醒阈值";
    case "exceeded":
      return "已超限";
    default:
      return "正常";
  }
}

/**
 * 评估预算状态。
 *
 * 规则：
 * - `spent / limit >= warnRatio`（默认 0.8）→ `warn`
 * - `spent / limit >= 1.0` → `exceeded`
 * - `limitUsd <= 0` 视为未设置预算 → `ok`（不提醒）
 * - 默认 `enforce = false`：**只提醒不阻断**，`blocking` 恒为 false
 * - 节流：同一 `budgetKey` 同一档位只提醒一次（`state` 已提醒过则 `shouldNotify = false`）
 */
export function evaluateBudget(
  options: BudgetEvaluationOptions,
  state?: BudgetState,
): BudgetEvaluation {
  const spentUsd = Math.max(0, toFiniteNumber(options.spentUsd));
  const limitUsd = toFiniteNumber(options.limitUsd);
  const warnRatio = normalizeWarnRatio(options.warnRatio);
  const budgetKey = typeof options.budgetKey === "string" ? options.budgetKey : "";
  const period = options.period ?? "daily";
  const enforce = options.enforce === true;

  const hasLimit = limitUsd > 0;
  const ratio = hasLimit ? spentUsd / limitUsd : 0;
  const remainingUsd = hasLimit ? Math.max(0, limitUsd - spentUsd) : 0;
  const overspentUsd = hasLimit ? Math.max(0, spentUsd - limitUsd) : 0;

  const level: BudgetLevel = !hasLimit
    ? "ok"
    : ratio >= EXCEEDED_RATIO
      ? "exceeded"
      : ratio >= warnRatio
        ? "warn"
        : "ok";

  const key = notificationKey(budgetKey, level);
  // 未到阈值不提醒；已提醒过同一档位也不提醒。
  const shouldNotify = level !== "ok" && !hasNotified(state, key);

  // 默认只提醒不阻断；仅在显式 enforce 且已超限时才可能挂起。
  const blocking = enforce && level === "exceeded";
  const requiresConfirmation = blocking;

  const label = periodLabel(period);
  const limitText = hasLimit ? formatUsdAdaptive(limitUsd) : "未设置";
  const behaviour = blocking
    ? "已启用 enforce：超限将挂起请求（需二次确认）。"
    : "只提醒，不阻断请求。";

  const message =
    level === "ok"
      ? `预算${levelLabel(level)}：${label}已用 ${formatUsdAdaptive(spentUsd)} / ${limitText}` +
        `${hasLimit ? `（${formatPercent(ratio)}）` : ""}（${COST_BASIS_LABEL}）。${behaviour}`
      : `预算${levelLabel(level)}：${label}已用 ${formatUsdAdaptive(spentUsd)} / ${formatUsdAdaptive(limitUsd)}` +
        `（${formatPercent(ratio)}，剩余 ${formatUsdAdaptive(remainingUsd)}，${COST_BASIS_LABEL}）。${behaviour}`;

  return {
    level,
    ratio,
    remainingUsd,
    overspentUsd,
    shouldNotify,
    message,
    budgetKey,
    notificationKey: key,
    spentUsd,
    limitUsd,
    warnRatio,
    blocking,
    requiresConfirmation,
    action: blocking ? "suspend" : "notify",
  };
}

/**
 * 更新节流状态（纯函数，返回新对象，不改入参）。
 *
 * 仅在 `evaluation.shouldNotify` 为 true 时记录通知键；
 * 因此「连续多次同样触发」只有第一次会真正提醒。
 */
export function updateBudgetState(
  state: BudgetState | undefined,
  evaluation: BudgetEvaluation,
): BudgetState {
  const previous = state ?? {};
  const notifiedKeys = Array.isArray(previous.notifiedKeys) ? [...previous.notifiedKeys] : [];

  if (evaluation.shouldNotify && !notifiedKeys.includes(evaluation.notificationKey)) {
    notifiedKeys.push(evaluation.notificationKey);
  }

  return {
    lastNotifiedKey: evaluation.shouldNotify
      ? evaluation.notificationKey
      : previous.lastNotifiedKey,
    notifiedKeys,
  };
}

/** 评估 + 更新状态的组合（调用方一次拿到两样东西）。 */
export function evaluateAndUpdateBudget(
  options: BudgetEvaluationOptions,
  state?: BudgetState,
): { evaluation: BudgetEvaluation; state: BudgetState } {
  const evaluation = evaluateBudget(options, state);
  return { evaluation, state: updateBudgetState(state, evaluation) };
}

/** `/budget` 报告文案的可选附加信息。 */
export interface BudgetReportOptions {
  /** 预算周期（只影响文案）。 */
  period?: BudgetPeriod;
  /** 外推金额（USD，目录估算）；给了就多一行。 */
  projectedUsd?: number;
  /** 外推所依据的观测天数。 */
  observedDays?: number;
  /** 日均金额（USD，目录估算）；给了就多一行。 */
  dailyAverageUsd?: number;
  /** 外推依据文本（如 `×31 based on 6 days observed`）。 */
  projectionBasisText?: string;
  /** 外推不可用时的说明（如「观测数据不足，暂不外推」）。 */
  projectionNote?: string;
  /**
   * enforce 是否开启（默认 false = 只提醒不阻断）。
   * 只影响「已超限」状态行的措辞：开启时说明「记录并提示拦截」。
   */
  enforce?: boolean;
}

/**
 * `/budget` 的输出文案：额度 / 已用 / 剩余 / 状态（+ 可选外推）。
 *
 * 金额用自适应精度（`lib/money.ts`；小额不再被舍成 $0.00），并标注「目录估算」口径。
 */
export function formatBudgetReport(
  evaluation: BudgetEvaluation,
  options: BudgetReportOptions = {},
): string {
  const period = options.period ?? "daily";
  const lines: string[] = [`pi-spendscope · 预算（${COST_BASIS_LABEL}）`];

  lines.push(`周期：${periodLabel(period)}${evaluation.budgetKey ? `（${evaluation.budgetKey}）` : ""}`);
  lines.push(`额度：${evaluation.limitUsd > 0 ? formatUsdAdaptive(evaluation.limitUsd) : "未设置"}`);
  lines.push(
    `已用：${formatUsdAdaptive(evaluation.spentUsd)}` +
      `${evaluation.limitUsd > 0 ? `（${formatPercent(evaluation.ratio)}）` : ""}`,
  );
  lines.push(`剩余：${formatUsdAdaptive(evaluation.remainingUsd)}`);

  if (evaluation.overspentUsd > 0) {
    lines.push(`超额：${formatUsdAdaptive(evaluation.overspentUsd)}`);
  }

  const enforce = options.enforce === true;

  if (evaluation.level === "ok") {
    lines.push(`状态：正常（低于 ${formatPercent(evaluation.warnRatio)} 提醒阈值）`);
  } else if (evaluation.level === "warn") {
    lines.push(`状态：已达 ${formatPercent(evaluation.warnRatio)} 提醒阈值（只提醒，不阻断请求）`);
  } else {
    lines.push(
      enforce
        ? `状态：已超限（${formatPercent(EXCEEDED_RATIO)} 以上；enforce 已开启：记录并提示拦截，` +
          `插件不接管 Pi 请求流）`
        : `状态：已超限（${formatPercent(EXCEEDED_RATIO)} 以上，只提醒，不阻断请求）`,
    );
  }

  if (
    typeof options.dailyAverageUsd === "number" &&
    Number.isFinite(options.dailyAverageUsd)
  ) {
    const observed =
      typeof options.observedDays === "number" && Number.isFinite(options.observedDays)
        ? `（${options.observedDays} 天观测）`
        : "";
    lines.push(`日均：${formatUsdAdaptive(options.dailyAverageUsd)}${observed}`);
  }

  if (typeof options.projectedUsd === "number" && Number.isFinite(options.projectedUsd)) {
    const days =
      typeof options.observedDays === "number" && Number.isFinite(options.observedDays)
        ? `（基于 ${options.observedDays} 天观测）`
        : "";
    lines.push(`外推：${formatUsdAdaptive(options.projectedUsd)}${days}`);
  }

  if (typeof options.projectionBasisText === "string" && options.projectionBasisText.length > 0) {
    lines.push(`外推倍数：${options.projectionBasisText}`);
  }

  if (typeof options.projectionNote === "string" && options.projectionNote.length > 0) {
    lines.push(options.projectionNote);
  }

  return lines.join("\n");
}

/**
 * 提醒类型建议（对接 `ctx.ui.notify(message, type?)`）。
 * `warn` → warning；`exceeded` → error；其余 → info。
 */
export function budgetNotifyType(level: BudgetLevel): "info" | "warning" | "error" {
  switch (level) {
    case "exceeded":
      return "error";
    case "warn":
      return "warning";
    default:
      return "info";
  }
}

/* ------------------------------------------------------------------ *
 * 月度外推（按观测窗口日均外推 + 打印外推倍数）
 * ------------------------------------------------------------------ */

/** 本月天数的默认值（调用方应传入所在自然月的实际天数）。 */
export const DEFAULT_DAYS_IN_MONTH = 31;

/** 观测数据不足（观测天数 < 1）时的文案：不外推。 */
export const PROJECTION_INSUFFICIENT_TEXT = "观测数据不足，暂不外推";

/** 月度外推入参。 */
export interface MonthlyProjectionInput {
  /** 每个观测日的花费（USD，目录估算）。 */
  observedDailyTotals: readonly number[];
  /** 观测天数（≥ 1 才外推）。 */
  daysObserved: number;
  /** 本月天数（默认 31）。 */
  daysInMonth?: number;
}

/** 月度外推结果。 */
export interface MonthlyProjection {
  /** 日均花费（USD，目录估算）= 观测总额 / 观测天数。 */
  dailyAverage: number;
  /** 外推月度金额（USD，目录估算）= 日均 × `multiplier`。 */
  projectedMonthly: number;
  /** 外推倍数 = 本月天数（日均 × 该倍数 = 月度外推；如 31）。 */
  multiplier: number;
  /** 观测天数。 */
  daysObserved: number;
  /** 外推依据文本：`×31 based on 6 days observed`。 */
  basisText: string;
}

/**
 * 月度外推（纯函数）。
 *
 * - `dailyAverage` = 观测日总额 / 观测天数（金额口径：目录估算）。
 * - `projectedMonthly` = 日均 × 本月天数。
 * - `basisText` 形如 `×31 based on 6 days observed`（必须打印外推倍数）。
 * - **观测天数 < 1 时不外推**：返回 `null`，由调用方给出
 *   「观测数据不足，暂不外推」的文案。
 */
export function projectMonthlySpend(
  input: MonthlyProjectionInput,
): MonthlyProjection | null {
  const daysObserved = Math.floor(toFiniteNumber(input.daysObserved));
  if (daysObserved < 1) return null;

  const rawMonthDays = Math.floor(toFiniteNumber(input.daysInMonth ?? DEFAULT_DAYS_IN_MONTH));
  const multiplier = rawMonthDays >= 1 ? rawMonthDays : DEFAULT_DAYS_IN_MONTH;

  const totals = Array.isArray(input.observedDailyTotals) ? input.observedDailyTotals : [];
  let observedTotal = 0;
  for (const value of totals) {
    observedTotal += Math.max(0, toFiniteNumber(value));
  }

  const dailyAverage = observedTotal / daysObserved;

  return {
    dailyAverage,
    projectedMonthly: dailyAverage * multiplier,
    multiplier,
    daysObserved,
    basisText: `×${multiplier} based on ${daysObserved} days observed`,
  };
}

/* ------------------------------------------------------------------ *
 * enforce 显式开关（默认关闭；开启需二次确认）
 * ------------------------------------------------------------------ */

/**
 * enforce 开关的环境变量名（**只读**）。
 *
 * 插件不写 `~/.pi/agent/` 下任何文件（AGENTS.md 禁止改 settings.json）；
 * 跨进程持久化由用户自行设置该环境变量，进程内状态见 commands/budget.ts。
 */
export const BUDGET_ENFORCE_ENV = "PI_SPENDSCOPE_BUDGET_ENFORCE";

/** `/budget enforce on` 第一次执行时的确认提示（开启需二次确认）。 */
export const ENFORCE_CONFIRMATION_PROMPT =
  "将启用 enforce（超限将阻断后续请求），请再执行一次 `/budget enforce on` 确认";

/** enforce 开关动作。 */
export type EnforceToggleAction = "on" | "off";

/** `/budget enforce` 的参数解析结果。 */
export type EnforceToggleParse =
  | { action: EnforceToggleAction; invalid?: undefined }
  | { action?: undefined; invalid: true };

/**
 * 解析 `/budget enforce on|off` 的参数。
 *
 * 接受 `on` / `off`（以及 `1` / `0` / `true` / `false` / `enable` / `disable` / `开` / `关`）；
 * 空串或无法识别 → `invalid`（由调用方给用法提示，不抛错）。
 */
export function parseEnforceToggle(input: string | undefined): EnforceToggleParse {
  const raw = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (raw.length === 0) return { invalid: true };
  if (["on", "enable", "enabled", "1", "true", "yes", "开", "开启"].includes(raw)) {
    return { action: "on" };
  }
  if (["off", "disable", "disabled", "0", "false", "no", "关", "关闭"].includes(raw)) {
    return { action: "off" };
  }
  return { invalid: true };
}

/** 环境变量里的 enforce 是否为开启（`1` / `true` / `on` / `yes`）。 */
export function isEnforceEnabledInEnv(
  env: Record<string, string | undefined> | undefined,
): boolean {
  const raw = env?.[BUDGET_ENFORCE_ENV];
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

/** enforce 命中时的回执。 */
export interface EnforceNotice {
  /** 是否命中 enforce（enforce 开启且已超限）。 */
  triggered: boolean;
  /** 回执文案；未命中时为空串。 */
  text: string;
}

/** 预算键对应的周期中文名（文案用）。 */
function budgetKeyLabel(budgetKey: string): string {
  if (budgetKey.startsWith("month:")) return "本月";
  if (budgetKey.startsWith("day:")) return "今日";
  return "当前周期";
}

/**
 * enforce 命中时的回执文案。
 *
 * 口径纪律：文案中的「本次请求被拦截」是**插件的拦截判定**；
 * 插件不接管 Pi 的请求发送（不中断请求流），因此同时如实说明
 * 「已记录超限并提示」，不吹嘘已真正阻断请求。
 */
export function buildEnforceNotice(
  evaluation: BudgetEvaluation,
  enforce: boolean,
): EnforceNotice {
  if (!enforce || evaluation.level !== "exceeded") return { triggered: false, text: "" };

  const label = budgetKeyLabel(evaluation.budgetKey);
  const text =
    `enforce：本次请求被拦截（${label}已用 ${formatUsdAdaptive(evaluation.spentUsd)} / ` +
    `${formatUsdAdaptive(evaluation.limitUsd)}，超额 ${formatUsdAdaptive(evaluation.overspentUsd)}，` +
    `${COST_BASIS_LABEL}）。已记录超限并提示：pi-spendscope 不接管 Pi 的请求发送，` +
    `真正的请求中断需由 Pi 侧执行。`;

  return { triggered: true, text };
}
