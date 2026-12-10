/**
 * `/budget` 命令 —— 今日 / 本月预算检查（薄壳：读账本 → 评估 → 文案 + 阈值提醒节流）。
 *
 * 约定来源：
 * - 阈值与默认行为：docs/04-设计方案.md §3.4「预算护栏（poliora）」
 *   （50% 静默、80% 提醒一次、100% 提醒；**默认不阻断**）
 * - 阈值判定 / 提醒节流 / 展示文案：lib/budget.ts（纯函数，只读依赖）
 * - 额度来源：环境变量 `PI_SPENDSCOPE_BUDGET_DAILY` / `PI_SPENDSCOPE_BUDGET_MONTHLY`（USD 数字）
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6、AGENTS.md
 *
 * 【金额口径】预算的「已用」= **普通调用总额**（usage 桶），
 * 与 `/spend` 的「今日总额」和状态栏的「今日 $」同一口径；
 * 压缩成本（compaction 桶）在 `/spend` 里单列，同样不计入预算。
 *
 * 【默认不阻断】本命令**只产出提醒文案**，不取消、不挂起任何请求；
 * lib/budget.ts 里的 `enforce`（显式 opt-in 才可能挂起）在本命令中恒为 false，
 * 不对外暴露任何未实现的开关。
 *
 * 【提醒节流】达到 80% 阈值（`warn` 档）或超限（`exceeded` 档）时提醒一次；
 * 同一预算键同一档位只提醒一次（节流状态由 lib/budget.ts 的 `BudgetState` 承担），
 * 跨天 / 换预算键 / 升级档位会再次提醒。
 *
 * 本文件只做 IO 与 Pi 交互（读账本 + notify）；阈值判定与文案全在 lib/budget.ts 的纯函数里。
 */
import {
  budgetNotifyType,
  createBudgetState,
  dailyBudgetKey,
  evaluateAndUpdateBudget,
  formatBudgetReport,
  monthlyBudgetKey,
  DEFAULT_WARN_RATIO,
  type BudgetEvaluation,
  type BudgetPeriod,
  type BudgetState,
} from "../lib/budget.ts";
import { aggregate, type SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import { isOnLocalDay, localDayKey } from "../lib/spend.ts";

/** 命令名（Pi 侧以 `/budget` 调用）。 */
export const BUDGET_COMMAND_NAME = "budget";

/** 命令描述（出现在斜杠命令补全里）。 */
export const BUDGET_COMMAND_DESCRIPTION =
  "查看今日 / 本月预算进度（目录估算口径；默认只提醒，不阻断请求）";

/** 今日额度环境变量（USD 数字）。 */
export const BUDGET_DAILY_ENV = "PI_SPENDSCOPE_BUDGET_DAILY";

/** 本月额度环境变量（USD 数字）。 */
export const BUDGET_MONTHLY_ENV = "PI_SPENDSCOPE_BUDGET_MONTHLY";

/** 可选参数：只显示某个周期。 */
export const BUDGET_PERIOD_VALUES: readonly string[] = ["daily", "monthly"];

/**
 * 解析额度：环境变量里的 USD 数字。
 *
 * 容忍 `$` 前缀与千分位逗号（`$5` / `5.5` / `1,000`）；非法、非有限或 ≤0 一律视为「未设置」（返回 0）。
 */
export function parseBudgetLimit(raw: string | undefined): number {
  if (typeof raw !== "string") return 0;
  const normalized = raw.trim().replace(/^\$/, "").replace(/,/g, "");
  if (normalized.length === 0) return 0;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** 本地时区的自然月前缀（YYYY-MM）。 */
function localMonthPrefix(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** 事件是否落在「本月」的本地自然月内；时间戳无法解析时判为否（不抛错）。 */
function isOnLocalMonth(ts: string, today: Date): boolean {
  const time = Date.parse(ts);
  if (!Number.isFinite(time)) return false;
  return localDayKey(new Date(time)).startsWith(localMonthPrefix(today));
}

/** 某周期的「已用」金额（usage 桶 = 普通调用总额，compaction 单列不计入）。 */
function spentForPeriod(
  events: readonly SpendEvent[],
  period: BudgetPeriod,
  today: Date,
): number {
  const scoped = events.filter((event) =>
    period === "daily" ? isOnLocalDay(event.ts, today) : isOnLocalMonth(event.ts, today),
  );
  return aggregate(scoped).usage.totalCost;
}

/** 命令输入：路径 / 环境变量 / 事件都可注入（测试用）。 */
export interface BudgetCommandInput {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  /** 直接注入事件（测试用）；缺省则从账本文件读取。 */
  events?: readonly SpendEvent[];
  /** 要展示的周期；缺省为今日 + 本月。 */
  periods?: readonly BudgetPeriod[];
}

/** 单个周期的评估结果。 */
export interface BudgetPeriodReport {
  /** 周期。 */
  period: BudgetPeriod;
  /** 预算键（`day:YYYY-MM-DD` / `month:YYYY-MM`）。 */
  budgetKey: string;
  /** 已用金额（USD，目录估算）。 */
  spentUsd: number;
  /** 额度（USD）；0 = 未设置。 */
  limitUsd: number;
  /** lib/budget.ts 的评估结果。 */
  evaluation: BudgetEvaluation;
  /** 该周期的展示行（不含报告标题）。 */
  lines: string[];
}

/** `/budget` 的报告。 */
export interface BudgetCommandReport {
  /** 完整输出文案。 */
  text: string;
  /** 各周期的评估结果。 */
  periods: BudgetPeriodReport[];
  /** 是否至少配置了一个额度。 */
  hasAnyLimit: boolean;
}

/**
 * 解析斜杠命令参数 → 要展示的周期。
 *
 * 空串 → 今日 + 本月；`daily` / `monthly` → 只看该周期；其它值 → 仍展示全部，
 * 但 `unknown` 字段带回原值，由调用方给友好提示（不抛错）。
 */
export function parseBudgetPeriods(input: string | undefined): {
  periods: BudgetPeriod[];
  unknown?: string;
} {
  const raw = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (raw.length === 0) return { periods: ["daily", "monthly"] };
  if (raw === "daily") return { periods: ["daily"] };
  if (raw === "monthly") return { periods: ["monthly"] };
  return { periods: ["daily", "monthly"], unknown: raw };
}

/** 该周期的额度（来自环境变量）。 */
function limitForPeriod(
  period: BudgetPeriod,
  env: Record<string, string | undefined>,
): number {
  return period === "daily"
    ? parseBudgetLimit(env[BUDGET_DAILY_ENV])
    : parseBudgetLimit(env[BUDGET_MONTHLY_ENV]);
}

/** 该周期的预算键。 */
function keyForPeriod(period: BudgetPeriod, today: Date): string {
  return period === "daily" ? dailyBudgetKey(today) : monthlyBudgetKey(today);
}

/**
 * 周期展示行：复用 lib/budget.ts 的 `formatBudgetReport`，
 * 去掉它的标题行（标题由整份报告统一给一次）。
 */
function periodLines(evaluation: BudgetEvaluation, period: BudgetPeriod): string[] {
  return formatBudgetReport(evaluation, { period }).split("\n").slice(1);
}

/** 未配置额度的友好提示（说明怎么配，不编造未实现的开关）。 */
function limitHint(periodReports: readonly BudgetPeriodReport[]): string[] {
  const missing = periodReports.filter((periodReport) => periodReport.limitUsd <= 0);
  if (missing.length === 0) return [];

  const lines: string[] = [
    `提示：${missing.map((item) => (item.period === "daily" ? "今日" : "本月")).join(" / ")}未设置预算额度（额度 = 0 视为未设置）。`,
  ];
  if (missing.some((item) => item.period === "daily")) {
    lines.push(`· ${BUDGET_DAILY_ENV} —— 今日额度（USD 数字），例如 ${BUDGET_DAILY_ENV}=5`);
  }
  if (missing.some((item) => item.period === "monthly")) {
    lines.push(`· ${BUDGET_MONTHLY_ENV} —— 本月额度（USD 数字），例如 ${BUDGET_MONTHLY_ENV}=50`);
  }
  lines.push("说明：预算只提醒，不阻断请求（默认不阻断）。");
  return lines;
}

/**
 * 采集并评估预算（读账本 → 各周期评估 → 文案）。
 *
 * 传入 `state` 时会一并返回**更新后的节流状态**（同一预算键同一档位只提醒一次）。
 * 读账本失败（文件损坏、权限问题等）时退化为空账本，返回友好空态而不是抛错。
 */
export function collectBudgetReport(
  input: BudgetCommandInput,
  state?: BudgetState,
): { report: BudgetCommandReport; state: BudgetState } {
  const env = input.env ?? process.env;
  const today = input.today ?? new Date();
  const periods = input.periods ?? ["daily", "monthly"];

  let events: readonly SpendEvent[] = input.events ?? [];
  if (!input.events) {
    try {
      events = readSpendEvents(resolveLedgerFile({ cwd: input.cwd, env }));
    } catch {
      events = [];
    }
  }

  let currentState: BudgetState = state ?? createBudgetState();
  const periodReports: BudgetPeriodReport[] = [];

  for (const period of periods) {
    const spentUsd = spentForPeriod(events, period, today);
    const limitUsd = limitForPeriod(period, env);
    const budgetKey = keyForPeriod(period, today);
    const { evaluation, state: nextState } = evaluateAndUpdateBudget(
      {
        spentUsd,
        limitUsd,
        warnRatio: DEFAULT_WARN_RATIO,
        budgetKey,
        period,
        enforce: false,
      },
      currentState,
    );
    currentState = nextState;
    periodReports.push({
      period,
      budgetKey,
      spentUsd,
      limitUsd,
      evaluation,
      lines: periodLines(evaluation, period),
    });
  }

  const lines: string[] = ["pi-spendscope · 预算（目录估算）"];
  for (const periodReport of periodReports) {
    lines.push(...periodReport.lines);
  }

  const hasAnyLimit = periodReports.some((periodReport) => periodReport.limitUsd > 0);
  lines.push(...limitHint(periodReports));

  return {
    report: { text: lines.join("\n"), periods: periodReports, hasAnyLimit },
    state: currentState,
  };
}

/** 生成 `/budget` 的输出文案。 */
export function renderBudgetReport(input: BudgetCommandInput): string {
  return collectBudgetReport(input).report.text;
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface BudgetCommandContext {
  /** 项目工作目录（决定账本位置）。 */
  cwd: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 斜杠命令参数（可选：`daily` / `monthly`）。 */
  args?: string;
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}

/**
 * 提醒节流状态（模块级）：**同一预算键同一档位只提醒一次**，
 * 避免用户反复跑 `/budget` 时被同一条提醒刷屏。
 */
let notifyState: BudgetState = createBudgetState();

/** 重置提醒节流状态（测试用）。 */
export function resetBudgetNotifyState(): void {
  notifyState = createBudgetState();
}

/**
 * 执行 `/budget`：评估今日 / 本月预算 → 通过 `ctx.ui.notify` 输出报告，
 * 达阈值（80%）或超限时**额外提醒一次**（同一预算键同一档位只提醒一次）。
 *
 * 只读本地账本，不改模型、不改缓存参数、不阻断请求。
 */
export function runBudgetCommand(ctx: BudgetCommandContext): string {
  const env = ctx.env ?? process.env;
  const parsed = parseBudgetPeriods(ctx.args);
  const { report, state } = collectBudgetReport(
    { cwd: ctx.cwd, env, today: ctx.today, periods: parsed.periods },
    notifyState,
  );
  notifyState = state;

  let text = report.text;
  if (parsed.unknown !== undefined) {
    text += `\n提示：未知参数「${parsed.unknown}」，可用：${BUDGET_PERIOD_VALUES.join(" / ")}（不填则显示全部）。`;
  }

  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }

  // 阈值提醒：达 80% 提醒一次、超限提醒一次（节流状态已由 lib/budget.ts 维护）。
  for (const periodReport of report.periods) {
    if (!periodReport.evaluation.shouldNotify) continue;
    try {
      ctx.ui?.notify?.(
        periodReport.evaluation.message,
        budgetNotifyType(periodReport.evaluation.level),
      );
    } catch {
      // UI 不可用时静默忽略。
    }
  }

  return text;
}
