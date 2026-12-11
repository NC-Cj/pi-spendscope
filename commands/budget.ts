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
 * `enforce` 默认关闭，只有用户显式 `/budget enforce on`（且二次确认）后才开启；
 * 开启后超限也只是**记录超限并提示**（回执写明「本次请求被拦截」），
 * 插件不接管 Pi 的请求发送，不会真正中断请求流。
 *
 * 【月度外推】本月的已用按观测窗口的日均外推，并打印外推倍数
 * （如 `×31 based on 6 days observed`）；观测天数不足则不外推。
 *
 * 【提醒节流】达到 80% 阈值（`warn` 档）或超限（`exceeded` 档）时提醒一次；
 * 同一预算键同一档位只提醒一次（节流状态由 lib/budget.ts 的 `BudgetState` 承担），
 * 跨天 / 换预算键 / 升级档位会再次提醒。
 *
 * 本文件只做 IO 与 Pi 交互（读账本 + notify）；阈值判定与文案全在 lib/budget.ts 的纯函数里。
 */
import {
  budgetNotifyType,
  buildEnforceNotice,
  createBudgetState,
  dailyBudgetKey,
  evaluateAndUpdateBudget,
  isEnforceEnabledInEnv,
  monthlyBudgetKey,
  parseEnforceToggle,
  periodLabel,
  projectMonthlySpend,
  BUDGET_ENFORCE_ENV,
  DEFAULT_WARN_RATIO,
  ENFORCE_CONFIRMATION_PROMPT,
  EXCEEDED_RATIO,
  PROJECTION_INSUFFICIENT_TEXT,
  type BudgetEvaluation,
  type BudgetPeriod,
  type BudgetState,
  type EnforceToggleAction,
  type MonthlyProjection,
} from "../lib/budget.ts";
import { aggregate, type SpendEvent } from "../lib/ledger.ts";
import { readSpendEvents, resolveLedgerFile } from "../lib/ledger-store.ts";
import { formatUsdAdaptive } from "../lib/money.ts";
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

/** enforce 开关环境变量（只读；插件不写 `~/.pi/agent/` 下任何文件）。 */
export { BUDGET_ENFORCE_ENV };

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

/** 本地时区自然月的天数（如 2026-12 → 31，2026-02 → 28）。 */
export function daysInMonthOf(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
}

/** 观测窗口结果：本月每个有花费的自然日的花费合计。 */
export interface ObservedDailySpend {
  /** 每个观测日的花费（USD，目录估算；usage 桶口径）。 */
  dailyTotals: number[];
  /** 观测天数（有花费的自然日数）。 */
  daysObserved: number;
}

/**
 * 本月内每个**有花费**的自然日的花费合计（usage 桶口径；compaction 单列不计入）。
 *
 * 与 `spentForPeriod` 同一口径（aggregate 的 usage 桶 + 去重键），
 * 因此各日之和 = 本月已用。
 */
export function observedDailySpend(
  events: readonly SpendEvent[],
  today: Date,
): ObservedDailySpend {
  const byDay = new Map<string, SpendEvent[]>();

  for (const event of events) {
    if (event.kind === "compaction") continue;
    const time = Date.parse(event.ts);
    if (!Number.isFinite(time)) continue;
    const dayKey = localDayKey(new Date(time));
    if (!dayKey.startsWith(localMonthPrefix(today))) continue;
    const bucket = byDay.get(dayKey);
    if (bucket) bucket.push(event);
    else byDay.set(dayKey, [event]);
  }

  const dailyTotals: number[] = [];
  for (const dayEvents of byDay.values()) {
    const total = aggregate(dayEvents).usage.totalCost;
    if (total > 0) dailyTotals.push(total);
  }
  dailyTotals.sort((left, right) => left - right);

  return { dailyTotals, daysObserved: dailyTotals.length };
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
  /** enforce 是否开启（默认 false = 只提醒不阻断）。 */
  enforce?: boolean;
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
  /** 本周期的月度外推（仅月周期；null = 观测数据不足，不外推）。 */
  projection: MonthlyProjection | null;
}

/** `/budget` 的报告。 */
export interface BudgetCommandReport {
  /** 完整输出文案。 */
  text: string;
  /** 各周期的评估结果。 */
  periods: BudgetPeriodReport[];
  /** 是否至少配置了一个额度。 */
  hasAnyLimit: boolean;
  /** enforce 是否开启。 */
  enforceEnabled: boolean;
  /** enforce 命中时的回执文案（每个超限周期一条）。 */
  enforceNotices: string[];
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

/** `/budget` 的完整参数解析结果。 */
export interface BudgetCommandArgs {
  /** 要展示的周期。 */
  periods: BudgetPeriod[];
  /** 无法识别的周期参数（原值）。 */
  unknown?: string;
  /** enforce 开关动作（`/budget enforce on|off`）。 */
  enforce?: EnforceToggleAction;
  /** enforce 参数非法（如 `/budget enforce foo`）。 */
  enforceInvalid?: boolean;
}

/**
 * 解析斜杠命令参数。
 *
 * - 空串 → 今日 + 本月；`daily` / `monthly` → 只看该周期。
 * - `enforce on|off` → enforce 开关（开启需二次确认，由调用方处理）。
 * - 其它值 → 仍展示全部周期，但 `unknown` 字段带回原值，
 *   由调用方给友好提示（不抛错）。
 */
export function parseBudgetCommandArgs(input: string | undefined): BudgetCommandArgs {
  const raw = typeof input === "string" ? input.trim() : "";
  const parts = raw.split(/\s+/).filter((part) => part.length > 0);

  if (parts.length > 0 && parts[0].toLowerCase() === "enforce") {
    const toggle = parseEnforceToggle(parts[1]);
    if (toggle.action) return { periods: ["daily", "monthly"], enforce: toggle.action };
    return { periods: ["daily", "monthly"], enforceInvalid: true };
  }

  const parsed = parseBudgetPeriods(raw);
  return parsed.unknown === undefined
    ? { periods: parsed.periods }
    : { periods: parsed.periods, unknown: parsed.unknown };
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

/** 百分比文案（整数百分比，避免浮点尾巴：80% / 120%）。与 lib/budget.ts 保持一致。 */
function formatPercent(ratio: number): string {
  const percent = Math.round(ratio * 1000) / 10;
  return `${Number(percent.toFixed(1))}%`;
}

/**
 * 周期展示行。
 *
 * 【为什么命令层自己渲染】`lib/budget.ts` 的 `formatBudgetReport` 用固定两位小数的
 * `formatUsd`：真机实测 $0.0042 的「已用 / 剩余 / 日均」会显示成 $0.00（P0-2）。
 * 这里按同样的行结构自己渲染一遍，只把金额换成**自适应精度**
 * （`lib/money.ts` 的 `formatUsdAdaptive`），口径措辞与阈值文案保持不变。
 */
function periodLines(
  evaluation: BudgetEvaluation,
  period: BudgetPeriod,
  options: {
    projection?: MonthlyProjection | null;
    projectionNote?: string;
    enforce: boolean;
  },
): string[] {
  const lines: string[] = [];

  lines.push(
    `周期：${periodLabel(period)}${evaluation.budgetKey ? `（${evaluation.budgetKey}）` : ""}`,
  );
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

  const projection = options.projection ?? null;
  if (projection) {
    lines.push(`日均：${formatUsdAdaptive(projection.dailyAverage)}（${projection.daysObserved} 天观测）`);
    lines.push(
      `外推：${formatUsdAdaptive(projection.projectedMonthly)}（基于 ${projection.daysObserved} 天观测）`,
    );
    lines.push(`外推倍数：${projection.basisText}`);
  }

  if (typeof options.projectionNote === "string" && options.projectionNote.length > 0) {
    lines.push(options.projectionNote);
  }

  return lines;
}

/** 未配置额度的友好提示（说明怎么配，不编造未实现的开关）。 */
function limitHint(periodReports: readonly BudgetPeriodReport[], enforce: boolean): string[] {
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
  lines.push(
    enforce
      ? "说明：预算默认只提醒；enforce 已开启，超限时记录并提示拦截（不接管 Pi 请求流）。"
      : "说明：预算只提醒，不阻断请求（默认不阻断）。",
  );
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
  const enforce = input.enforce === true;

  for (const period of periods) {
    const spentUsd = spentForPeriod(events, period, today);
    const limitUsd = limitForPeriod(period, env);
    const budgetKey = keyForPeriod(period, today);
    // 命令层恒不挂起会话（`enforce` 恒 false 传给评估函数）；
    // enforce 的语义由本层的回执文案承担（见 buildEnforceNotice）。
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

    // 月度外推：按本月观测窗口的日均外推（观测天数不足则不外推）。
    let projection: MonthlyProjection | null = null;
    let projectionNote: string | undefined;
    if (period === "monthly") {
      const observed = observedDailySpend(events, today);
      projection = projectMonthlySpend({
        observedDailyTotals: observed.dailyTotals,
        daysObserved: observed.daysObserved,
        daysInMonth: daysInMonthOf(today),
      });
      if (projection === null) projectionNote = PROJECTION_INSUFFICIENT_TEXT;
    }

    periodReports.push({
      period,
      budgetKey,
      spentUsd,
      limitUsd,
      evaluation,
      lines: periodLines(evaluation, period, { projection, projectionNote, enforce }),
      projection,
    });
  }

  const lines: string[] = ["pi-spendscope · 预算（目录估算）"];
  for (const periodReport of periodReports) {
    lines.push(...periodReport.lines);
  }

  lines.push(
    enforce
      ? "enforce：已开启（超限时记录并提示拦截；插件不接管 Pi 的请求发送）"
      : "enforce：未开启（默认只提醒，不阻断任何请求）",
  );

  const hasAnyLimit = periodReports.some((periodReport) => periodReport.limitUsd > 0);
  lines.push(...limitHint(periodReports, enforce));

  // enforce 命中（已超限）→ 回执文案（写入输出，并用于 error 提示）。
  const enforceNotices: string[] = [];
  for (const periodReport of periodReports) {
    const notice = buildEnforceNotice(periodReport.evaluation, enforce);
    if (notice.triggered) enforceNotices.push(notice.text);
  }
  lines.push(...enforceNotices);

  return {
    report: {
      text: lines.join("\n"),
      periods: periodReports,
      hasAnyLimit,
      enforceEnabled: enforce,
      enforceNotices,
    },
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
 * enforce 状态（模块级，**进程内持久**，默认关闭）。
 *
 * - `enabled`：enforce 是否已开启（开启需二次确认）。
 * - `pendingConfirm`：已收到一次 `/budget enforce on`，等待二次确认。
 * - `initialized`：是否已从环境变量初始化过（避免重复读环境变量）。
 *
 * 持久化口径：插件**不写** `~/.pi/agent/` 下任何文件（AGENTS.md 禁止改 settings.json），
 * 因此跨进程持久化由用户自行设置 `PI_SPENDSCOPE_BUDGET_ENFORCE=1`；
 * 进程内状态在 Pi 会话生命周期内有效。
 */
let enforceState: {
  enabled: boolean;
  pendingConfirm: boolean;
  initialized: boolean;
} = { enabled: false, pendingConfirm: false, initialized: false };

/** 重置 enforce 状态（测试用）。 */
export function resetBudgetEnforceState(): void {
  enforceState = { enabled: false, pendingConfirm: false, initialized: false };
}

/** 当前 enforce 是否已开启（默认 false）。 */
export function isBudgetEnforceEnabled(): boolean {
  return enforceState.enabled;
}

/** 首次使用时从环境变量初始化 enforce（环境变量视为用户已显式 opt-in）。 */
function ensureEnforceInitialized(env: Record<string, string | undefined>): void {
  if (enforceState.initialized) return;
  enforceState.enabled = isEnforceEnabledInEnv(env);
  enforceState.pendingConfirm = false;
  enforceState.initialized = true;
}

/**
 * `/budget enforce on|off` 的状态转移。
 *
 * - `on`：第一次只给确认提示（**保持 enforce=false**），第二次才真正开启。
 * - `off`：立即关闭（回到默认只提醒不阻断）。
 */
function handleEnforceToggle(action: EnforceToggleAction): string {
  if (action === "off") {
    enforceState.enabled = false;
    enforceState.pendingConfirm = false;
    return "enforce 已关闭：回到默认行为（只提醒，不阻断任何请求）。";
  }

  if (enforceState.enabled) {
    return "enforce 已开启（无需重复确认）：超限时记录并提示拦截，插件不接管 Pi 的请求发送。";
  }

  if (enforceState.pendingConfirm) {
    enforceState.enabled = true;
    enforceState.pendingConfirm = false;
    return (
      "enforce 已开启：超限时记录并提示拦截（回执写明「本次请求被拦截」）。" +
      "说明：插件不接管 Pi 的请求发送，真正的请求中断需由 Pi 侧执行。"
    );
  }

  enforceState.pendingConfirm = true;
  return `${ENFORCE_CONFIRMATION_PROMPT}。当前 enforce 仍为关闭状态（未确认前不会拦截）。`;
}

/**
 * 执行 `/budget`：评估今日 / 本月预算 → 通过 `ctx.ui.notify` 输出报告，
 * 达阈值（80%）或超限时**额外提醒一次**（同一预算键同一档位只提醒一次）。
 *
 * `/budget enforce on|off` 走开关分支（开启需二次确认）。
 *
 * 只读本地账本，不改模型、不改缓存参数、不阻断请求。
 */
export function runBudgetCommand(ctx: BudgetCommandContext): string {
  const env = ctx.env ?? process.env;
  const args = parseBudgetCommandArgs(ctx.args);
  ensureEnforceInitialized(env);

  // enforce 开关分支：只返回开关结果（不混入预算报告）。
  if (args.enforceInvalid) {
    const text = "用法：/budget enforce on|off（enforce 默认关闭；开启需再执行一次 `/budget enforce on` 确认）。";
    try {
      ctx.ui?.notify?.(text, "info");
    } catch {
      // UI 不可用时静默忽略（返回值仍带完整文案）。
    }
    return text;
  }

  if (args.enforce !== undefined) {
    const text = handleEnforceToggle(args.enforce);
    try {
      ctx.ui?.notify?.(text, "info");
    } catch {
      // UI 不可用时静默忽略（返回值仍带完整文案）。
    }
    return text;
  }

  const { report, state } = collectBudgetReport(
    {
      cwd: ctx.cwd,
      env,
      today: ctx.today,
      periods: args.periods,
      enforce: enforceState.enabled,
    },
    notifyState,
  );
  notifyState = state;

  let text = report.text;
  if (args.unknown !== undefined) {
    text += `\n提示：未知参数「${args.unknown}」，可用：${BUDGET_PERIOD_VALUES.join(" / ")}（不填则显示全部）。`;
  }

  try {
    ctx.ui?.notify?.(text, "info");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }

  // 阈值提醒：达 80% 提醒一次、超限提醒一次（节流状态已由 lib/budget.ts 维护）。
  // enforce 开启且已超限时改发 enforce 回执（error），不再重复发通用档位提醒。
  for (const periodReport of report.periods) {
    const notice = buildEnforceNotice(periodReport.evaluation, enforceState.enabled);
    if (notice.triggered) {
      try {
        ctx.ui?.notify?.(notice.text, "error");
      } catch {
        // UI 不可用时静默忽略。
      }
      continue;
    }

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
