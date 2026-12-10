/**
 * 花费展示层 —— 纯函数（今日 / 本会话汇总 + 文案格式化）。
 *
 * 约定来源：
 * - 汇总口径（usage 桶 = 普通调用总额，compaction 桶单列）：lib/ledger.ts 的 aggregate
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6
 * - 状态栏与命令文案形态：docs/04-设计方案.md §4「命令与 UI」
 *
 * 本文件不依赖 Pi 运行时，也不做任何 IO：事件列表与「今天」都由调用方注入，
 * 因此可在无 Pi 环境下直接单测。命令与状态栏的绑定见 commands/spend.ts 与 index.ts。
 */
import { aggregate, type SpendEvent } from "./ledger.ts";

/** 金额口径的中文标注（与 AGENTS.md「报告中所有金额必须标注目录估算口径」一致）。 */
export const COST_BASIS_LABEL = "目录估算";

/**
 * 状态栏文本前缀。金额由 formatUsd 渲染（自带 `$`），
 * 因此最终状态栏文本形如「今日 $0.42」，含验收要求的「今日 $」字样。
 */
export const STATUS_TEXT_PREFIX = "今日 ";

/**
 * 金额格式化：固定两位小数（$0.42），负数前缀 `-`。
 * 非有限数值按 0 处理，避免展示 NaN / Infinity。
 */
export function formatUsd(amount: number): string {
  const value = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

/**
 * 本地时区自然日的键（YYYY-MM-DD）。
 *
 * 「今天」的边界定义：**运行机器本地时区的自然日**（00:00:00.000 起算）。
 * 事件时间戳（ISO 字符串）按本地时区落到哪一天来判断归属。
 */
export function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 事件是否落在「今天」的本地自然日内；时间戳无法解析时判为否（不抛错）。 */
export function isOnLocalDay(ts: string, today: Date): boolean {
  const time = Date.parse(ts);
  if (!Number.isFinite(time)) return false;
  return localDayKey(new Date(time)) === localDayKey(today);
}

/** 汇总参数：事件列表之外，「今天」与「本会话」都可注入。 */
export interface SpendReportOptions {
  /** 「今天」；缺省取当前时间。 */
  today?: Date;
  /** 当前会话 id；缺省则不统计本会话。 */
  sessionId?: string;
}

/**
 * 花费汇总结果。
 *
 * 口径：`todayTotal` / `sessionTotal` 只统计 usage 桶（普通模型调用），
 * 压缩成本在 `todayCompactionTotal` / `sessionCompactionTotal` 单列，不混入总额。
 */
export interface SpendReport {
  /** 今日普通调用总额（USD，目录估算）。 */
  todayTotal: number;
  todayCallCount: number;
  /** 今日压缩成本（单列，不计入 todayTotal）。 */
  todayCompactionTotal: number;
  todayCompactionCount: number;
  /** 本会话普通调用总额（USD，目录估算）。 */
  sessionTotal: number;
  sessionCallCount: number;
  /** 本会话压缩成本（单列，不计入 sessionTotal）。 */
  sessionCompactionTotal: number;
  sessionCompactionCount: number;
  currency: "USD";
  costBasis: "catalog-estimate";
  /** 今天（含压缩）是否有任何花费记录。 */
  hasTodayData: boolean;
}

/**
 * 按「今天」与「本会话」汇总花费。
 *
 * 聚合复用 lib/ledger.ts 的 aggregate，因此去重键 `(sessionId, messageId)` 仍然生效：
 * 同一事件重复出现在列表里也只计一次。
 */
export function buildSpendReport(
  events: readonly SpendEvent[],
  options: SpendReportOptions = {},
): SpendReport {
  const today = options.today ?? new Date();
  const sessionId = options.sessionId;

  const todayEvents = events.filter((event) => isOnLocalDay(event.ts, today));
  const sessionEvents =
    typeof sessionId === "string" && sessionId.length > 0
      ? events.filter((event) => event.sessionId === sessionId)
      : [];

  const todaySummary = aggregate(todayEvents);
  const sessionSummary = aggregate(sessionEvents);

  return {
    todayTotal: todaySummary.usage.totalCost,
    todayCallCount: todaySummary.usage.count,
    todayCompactionTotal: todaySummary.compaction.totalCost,
    todayCompactionCount: todaySummary.compaction.count,
    sessionTotal: sessionSummary.usage.totalCost,
    sessionCallCount: sessionSummary.usage.count,
    sessionCompactionTotal: sessionSummary.compaction.totalCost,
    sessionCompactionCount: sessionSummary.compaction.count,
    currency: "USD",
    costBasis: "catalog-estimate",
    hasTodayData:
      todaySummary.usage.count > 0 || todaySummary.compaction.count > 0,
  };
}

/**
 * `/spend` 的输出文案。
 *
 * 无记录时给友好空态（不抛错、不显示空白金额）；压缩成本另起一行单列。
 */
export function formatSpendReport(report: SpendReport): string {
  const lines: string[] = [`pi-spendscope · 花费（${COST_BASIS_LABEL}）`];

  if (report.hasTodayData) {
    lines.push(`今日总额：${formatUsd(report.todayTotal)}（${report.todayCallCount} 次调用）`);
  } else {
    lines.push("今天还没有花钱记录。");
  }

  if (report.todayCompactionCount > 0) {
    lines.push(
      `今日压缩（单列，不计入总额）：${formatUsd(report.todayCompactionTotal)}（${report.todayCompactionCount} 次）`,
    );
  }

  if (report.sessionCallCount > 0 || report.sessionCompactionCount > 0) {
    lines.push(
      `本会话总额：${formatUsd(report.sessionTotal)}（${report.sessionCallCount} 次调用）`,
    );
  }

  if (report.sessionCompactionCount > 0) {
    lines.push(
      `本会话压缩（单列，不计入总额）：${formatUsd(report.sessionCompactionTotal)}（${report.sessionCompactionCount} 次）`,
    );
  }

  return lines.join("\n");
}

/**
 * 状态栏文本：形如 `今日 $0.42 · 目录估算`。
 *
 * 验收要求文本含「今日 $」且金额固定两位小数；口径标注保留在文案里。
 */
export function formatStatusText(report: SpendReport): string {
  return `${STATUS_TEXT_PREFIX}${formatUsd(report.todayTotal)} · ${COST_BASIS_LABEL}`;
}
