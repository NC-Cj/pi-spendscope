/**
 * 报告导出（md / csv / html）与脱敏 —— 纯渲染 + 可选写盘。
 *
 * 约定来源：
 * - 三种导出格式（md / csv / html）：docs/04-设计方案.md §4「命令与 UI」+ §6 目录约定
 *   （`lib/report.ts` = md / csv / html 导出）；
 * - 导出前自动脱敏（疑似凭证 `sk-` / `Bearer ` / 长 base64 一律替换为 `***`）：
 *   docs/04 §7「安全」+ docs/05-里程碑与验收.md §M4 第 5 条；
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6、AGENTS.md；
 * - findings 结构（call site / 类型 / 金额影响 / 证据）：lib/attribution.ts（只读依赖）；
 * - 节省额三档（determined / estimate / potential）：lib/savings.ts（只读依赖）；
 * - 花费汇总（今日 / 本会话）：lib/spend.ts（只读依赖）。
 *
 * 本模块**不做任何网络访问，也不读凭证文件**：
 * - 渲染函数（renderMarkdown / renderCsv / renderHtml）是纯函数；
 * - 只有 {@link exportReport} 在显式传入 `outDir` 时才用 `node:fs` 写盘，
 *   目录与文件名由调用方决定（写盘目录建议 `~/.pi/agent/pi-spendscope/reports/`）。
 *
 * 脱敏是**硬要求**：所有渲染出口的文本都先过 {@link sanitizeValue}，
 * 因此即使调用方直接喂进含密钥的样本，三种格式的输出里也只会出现 `***`。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Finding, FindingEvidence } from "./attribution.ts";
import { formatUsdAdaptive, formatUsdPrecise } from "./money.ts";
import { COST_BASIS_LABEL, type SpendReport } from "./spend.ts";
import { findingTier, type SavingsTier } from "./savings.ts";

/** 脱敏后的占位符（所有疑似凭证一律替换成它）。 */
export const REDACTION = "***";

/** 金额口径的中文标注（与 lib/spend.ts 一致，避免两处漂移）。 */
export { COST_BASIS_LABEL };

/**
 * 疑似凭证的识别规则（按顺序应用；先具体后宽泛）。
 *
 * 说明：
 * - `sk-` 一类**一律**替换（docs/04 §7 的口径是「一律替换为 `***`」），
 *   因此像 `task-` 这类普通词也会被过度脱敏——这是刻意的保守取舍（宁可少信息，不可漏密钥）；
 * - 长 base64 规则跳过「纯十六进制」串，避免把指纹（sha256 hex）抹掉。
 */
interface SecretRule {
  /** 规则名（便于排查为什么某段文本被替换）。 */
  name: string;
  /** 匹配规则（全局正则）。 */
  pattern: RegExp;
  /** 替换文本。 */
  replacement: string;
  /** 可选的二次判定：命中后返回 false 则**保留**原文（用于放过指纹类文本）。 */
  keep?: (matched: string) => boolean;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    name: "private-key-block",
    pattern: /-----BEGIN(?: [A-Z]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z]+)* PRIVATE KEY-----/g,
    replacement: REDACTION,
  },
  {
    name: "provider-api-key",
    // sk- / sk-ant- / sk-proj- 等一切 sk- 开头的凭证形态。
    pattern: /sk-[A-Za-z0-9_-]*/g,
    replacement: REDACTION,
  },
  {
    name: "slack-token",
    pattern: /xox[abprs]-[A-Za-z0-9-]*/g,
    replacement: REDACTION,
  },
  {
    name: "github-token",
    pattern: /(?:gh[pousr]_[A-Za-z0-9]{5,}|github_pat_[A-Za-z0-9_]{5,})/g,
    replacement: REDACTION,
  },
  {
    name: "aws-access-key",
    pattern: /AKIA[0-9A-Z]{12,}/g,
    replacement: REDACTION,
  },
  {
    name: "google-api-key",
    pattern: /AIza[0-9A-Za-z_-]{20,}/g,
    replacement: REDACTION,
  },
  {
    name: "bearer-token",
    // 只替换凭证部分，保留 `Bearer ` 前缀，便于人读出「这里是认证头」。
    pattern: /Bearer\s+[A-Za-z0-9._~+/=-]+/g,
    replacement: `Bearer ${REDACTION}`,
  },
  {
    name: "long-base64",
    pattern: /[A-Za-z0-9+/]{40,}={0,2}/g,
    replacement: REDACTION,
    // 纯十六进制串（指纹）保留。
    keep: (matched) => /^[0-9a-fA-F]+$/.test(matched),
  },
];

/**
 * 文本脱敏：把疑似凭证替换为 `***`。
 *
 * 非字符串输入按原样返回（调用方用 {@link sanitizeValue} 处理结构化数据）。
 */
export function sanitizeText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.pattern, (matched: string) => {
      if (rule.keep !== undefined && rule.keep(matched)) return matched;
      return rule.replacement;
    });
  }
  return out;
}

/**
 * 结构化数据脱敏：递归处理对象 / 数组 / 字符串（键名也一并脱敏）。
 *
 * 数字、布尔、null、undefined、Date 原样保留（类型不变）。
 */
export function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeText(value) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((item: unknown) => sanitizeValue(item)) as unknown as T;
  }
  if (value instanceof Date) return value;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeText(key)] = sanitizeValue(item);
    }
    return out as unknown as T;
  }
  return value;
}

/** 报告中的一条浪费点（扁平结构，证据为一行可读文本）。 */
export interface ReportFinding {
  /** finding id（可选，便于回指 `/waste --explain <id>`）。 */
  id?: string;
  /** finding 类型（prefix-drift / cold-start / model-switch / …）。 */
  type: string;
  /** 归组键。 */
  callSite: string;
  /** 时间戳（ISO 字符串，可选）。 */
  timestamp?: string;
  /** 金额影响（USD，目录估算口径）。 */
  costImpactUsd: number;
  /** 该条对应的节省额（USD，目录估算口径，可选）。 */
  savingsUsd?: number;
  /** 节省档（determined / estimate / potential，可选）。 */
  tier?: SavingsTier | string;
  /** 置信档（high / medium / low，可选）。 */
  confidence?: string;
  /** 是否 potential 类（true = 不可引用金额）。 */
  potential?: boolean;
  /** 证据（人类可读的一行文本）。 */
  evidence?: string;
}

/** 模型未知时的展示文案（provider / model 都取不到时使用）。 */
export const MODEL_UNKNOWN_LABEL = "模型未知";

/**
 * 账本事件 → 模型展示文案。
 *
 * - `modelUnknown === true` 或 provider/model 同时为 `unknown` → 「模型未知」；
 * - 已知 → 显示模型名（没有模型名时退回 provider）。
 */
export function formatModelLabel(event: {
  provider?: string;
  model?: string;
  modelUnknown?: boolean;
}): string {
  const provider = typeof event.provider === "string" ? event.provider : "";
  const model = typeof event.model === "string" ? event.model : "";
  const unknown =
    event.modelUnknown === true || (provider === "unknown" && model === "unknown");
  if (unknown) return MODEL_UNKNOWN_LABEL;
  if (model !== "" && model !== "unknown") return model;
  if (provider !== "" && provider !== "unknown") return provider;
  return MODEL_UNKNOWN_LABEL;
}

/** 报告中的一条压缩条目（provider / model 缺失时展示「模型未知」）。 */
export interface ReportCompactionEntry {
  /** 时间（ISO 字符串）。 */
  timestamp?: string;
  /** provider（未知时为 `unknown`）。 */
  provider: string;
  /** 模型（未知时为 `unknown`）。 */
  model: string;
  /** 模型未知标记。 */
  modelUnknown?: boolean;
  /** 压缩金额（USD，目录估算口径；**不计入普通调用总额**）。 */
  amountUsd: number;
}

/** 报告数据（三格式共用的输入结构）。 */
export interface SpendReportData {
  /** 导出时间（ISO 字符串，可选）。 */
  generatedAt?: string;
  /** 总量（USD，目录估算口径）：本次导出覆盖的花费合计，由调用方按自己的口径给出。 */
  totalUsd?: number;
  /** 今日普通调用总额（USD，目录估算口径）。 */
  todayTotalUsd?: number;
  /** 今日调用次数。 */
  todayCallCount?: number;
  /** 本会话普通调用总额（USD，目录估算口径）。 */
  sessionTotalUsd?: number;
  /** 本会话调用次数。 */
  sessionCallCount?: number;
  /** 压缩成本（单列，不计入上面的总额）。 */
  compactionTotalUsd?: number;
  /** 压缩次数。 */
  compactionCallCount?: number;
  /** 压缩条目（逐条展示 provider / model；未知时显示「模型未知」）。 */
  compactionEntries?: readonly ReportCompactionEntry[];
  /** 浪费点清单。 */
  findings?: readonly ReportFinding[];
  /** 确定节省额（USD，目录估算口径）。 */
  confirmedSavingsUsd?: number;
  /** potential 节省额（USD，目录估算口径；**不可引用**）。 */
  potentialSavingsUsd?: number;
  /** 币种（默认 USD）。 */
  currency?: string;
  /** 备注（逐行展示）。 */
  notes?: readonly string[];
  /** 附加字段（任意结构；导出前会被脱敏）。 */
  extra?: Record<string, unknown>;
}

/** buildReportData 的入参。 */
export interface BuildReportDataInput {
  /** 花费汇总（lib/spend.ts 的 SpendReport，只读复用）。 */
  spend?: SpendReport;
  /** 归因 findings（lib/attribution.ts 的 Finding，只读复用）。 */
  findings?: readonly Finding[];
  /** 节省额（lib/savings.ts 的 summarizeSavings 结果，或手工给出）。 */
  savings?: { confirmedUsd?: number; potentialUsd?: number; estimateUsd?: number };
  /** 压缩条目（只影响展示，不参与任何金额汇总）。 */
  compactionEntries?: readonly ReportCompactionEntry[];
  /** 总量（缺省不展示；由调用方按自己的口径给出）。 */
  totalUsd?: number;
  /** 导出时间（ISO 字符串）。 */
  generatedAt?: string;
  /** 备注。 */
  notes?: readonly string[];
  /** 附加字段。 */
  extra?: Record<string, unknown>;
}

/** 把结构化证据转成一行可读文本。 */
function evidenceText(evidence: FindingEvidence): string {
  switch (evidence.kind) {
    case "prefix-drift":
      return `公共前缀 ${evidence.prefixBytes}B < 稳定前缀 ${evidence.stablePrefixBytes}B（分叉偏移 ${evidence.divergenceOffset}B · ${evidence.volatileReason}）`;
    case "cold-start":
      return `窗口内无历史请求（priorRequestCount=${evidence.priorRequestCount}）`;
    case "model-switch":
      return `模型切换 ${evidence.fromProvider}/${evidence.fromModel} → ${evidence.toProvider}/${evidence.toModel}`;
    case "idle-over-ttl":
      return `空闲 ${evidence.idleMs}ms > TTL ${evidence.ttlMs}ms（${evidence.ttlTier}）`;
    case "cache-disabled":
      return `provider ${evidence.provider} 支持缓存但请求未启用`;
    case "batch-candidate":
      return `${evidence.strategy} 候选（假设：${evidence.assumption}）`;
  }
}

/** finding → 报告行（扁平结构 + 证据文本）。 */
export function findingToReportFinding(finding: Finding): ReportFinding {
  return {
    id: finding.id,
    type: finding.type,
    callSite: finding.callSite,
    timestamp: finding.timestamp,
    costImpactUsd: finding.costImpactUsd,
    tier: findingTier(finding),
    confidence: finding.confidence,
    potential: finding.potential,
    evidence: evidenceText(finding.evidence),
  };
}

/**
 * 组装报告数据（把 spend / findings / savings 汇成一份三格式共用的结构）。
 *
 * 纯函数；不写盘、不联网。
 */
export function buildReportData(input: BuildReportDataInput): SpendReportData {
  const spend = input.spend;
  const findings = (input.findings ?? []).map((finding) => findingToReportFinding(finding));
  const data: SpendReportData = {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    totalUsd: input.totalUsd,
    todayTotalUsd: spend?.todayTotal,
    todayCallCount: spend?.todayCallCount,
    sessionTotalUsd: spend?.sessionTotal,
    sessionCallCount: spend?.sessionCallCount,
    compactionTotalUsd:
      spend === undefined ? undefined : spend.todayCompactionTotal + spend.sessionCompactionTotal,
    compactionCallCount:
      spend === undefined ? undefined : spend.todayCompactionCount + spend.sessionCompactionCount,
    compactionEntries: input.compactionEntries ?? [],
    findings,
    confirmedSavingsUsd: input.savings?.confirmedUsd,
    potentialSavingsUsd: input.savings?.potentialUsd,
    currency: "USD",
  };
  if (input.notes !== undefined) data.notes = [...input.notes];
  if (input.extra !== undefined) data.extra = { ...input.extra };
  return data;
}

/**
 * CSV 金额列的最小小数位数。
 *
 * 【为什么】CSV 是给机器读 + 人复核用的，**不允许把信息舍掉**：
 * 真机实测 $0.0042 的账本在两位小数下会被写成 `0.00`，金额列就失去了意义。
 * 因此 CSV 金额列至少保留 4 位小数（更小的金额按自适应规则用 6 位）。
 */
export const CSV_MIN_DECIMALS = 4;

/**
 * 金额 → 纯数字文本（CSV 用；不带货币符号，至少 {@link CSV_MIN_DECIMALS} 位小数）。
 *
 * 不带货币符号：CSV 金额列要能被 `split(",")` 之后直接 `Number()` 解析。
 */
export function formatAmountPlain(amount: number): string {
  return formatUsdPrecise(amount, CSV_MIN_DECIMALS);
}

/** Markdown 表格单元格转义（`|` 与换行会破坏表格结构）。 */
function escapeMarkdownCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** HTML 文本转义（`&` `<` `>` `"` `'` 全部转义，杜绝未转义脚本片段）。 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** CSV 字段转义（含逗号 / 引号 / 换行的字段加引号，内部引号成对）。 */
export function escapeCsvField(field: string): string {
  const value = field ?? "";
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 汇总行（md / html / csv 共用的同一组数字）。 */
interface SummaryRow {
  label: string;
  amountUsd: number | undefined;
  count: number | undefined;
}

function summaryRows(report: SpendReportData): SummaryRow[] {
  const rows: SummaryRow[] = [];
  if (report.totalUsd !== undefined) {
    rows.push({ label: "总量", amountUsd: report.totalUsd, count: undefined });
  }
  if (report.todayTotalUsd !== undefined) {
    rows.push({
      label: "今日",
      amountUsd: report.todayTotalUsd,
      count: report.todayCallCount,
    });
  }
  if (report.sessionTotalUsd !== undefined) {
    rows.push({
      label: "本会话",
      amountUsd: report.sessionTotalUsd,
      count: report.sessionCallCount,
    });
  }
  if (report.compactionTotalUsd !== undefined) {
    rows.push({
      label: "压缩（单列）",
      amountUsd: report.compactionTotalUsd,
      count: report.compactionCallCount,
    });
  }
  return rows;
}

/** 报告标题行（口径标注 + 导出时间）。 */
function metaLine(report: SpendReportData): string {
  const parts = [`金额口径：${COST_BASIS_LABEL}（cost.totalFromProvider=false）`];
  if (report.generatedAt !== undefined) parts.push(`导出时间：${report.generatedAt}`);
  if (report.currency !== undefined) parts.push(`币种：${report.currency}`);
  return parts.join(" · ");
}

/**
 * 渲染 Markdown 报告。
 *
 * 纯函数：先脱敏再渲染，输出里不会出现疑似凭证原文。
 */
export function renderMarkdown(report: SpendReportData): string {
  const safe = sanitizeValue(report);
  const lines: string[] = [];

  lines.push("# pi-spendscope 报告");
  lines.push("");
  lines.push(`> ${metaLine(safe)}`);
  lines.push("");

  const rows = summaryRows(safe);
  lines.push("## 花费汇总");
  lines.push("");
  if (rows.length === 0) {
    lines.push("（本次导出没有花费汇总数据）");
  } else {
    lines.push("| 项目 | 金额 | 次数 |");
    lines.push("| --- | --- | --- |");
    for (const row of rows) {
      const amount = row.amountUsd === undefined ? "—" : formatUsdAdaptive(row.amountUsd);
      const count = row.count === undefined ? "—" : String(row.count);
      lines.push(`| ${escapeMarkdownCell(row.label)} | ${amount} | ${count} |`);
    }
  }
  lines.push("");

  if (safe.confirmedSavingsUsd !== undefined || safe.potentialSavingsUsd !== undefined) {
    lines.push("## 节省额");
    lines.push("");
    if (safe.confirmedSavingsUsd !== undefined) {
      lines.push(
        `- 确定节省额：${formatUsdAdaptive(safe.confirmedSavingsUsd)}（${COST_BASIS_LABEL}）`,
      );
    }
    if (safe.potentialSavingsUsd !== undefined) {
      lines.push(
        `- 潜在节省额：${formatUsdAdaptive(safe.potentialSavingsUsd)}（${COST_BASIS_LABEL}；potential，不可直接引用）`,
      );
    }
    lines.push("");
  }

  const compactionEntries = safe.compactionEntries ?? [];
  lines.push(`## 压缩条目（${compactionEntries.length} 条）`);
  lines.push("");
  if (compactionEntries.length === 0) {
    lines.push("（没有压缩记录）");
  } else {
    lines.push("| 时间 | 模型 | 金额 |");
    lines.push("| --- | --- | --- |");
    for (const entry of compactionEntries) {
      lines.push(
        `| ${escapeMarkdownCell(entry.timestamp ?? "—")} | ${escapeMarkdownCell(
          formatModelLabel(entry),
        )} | ${formatUsdAdaptive(entry.amountUsd)} |`,
      );
    }
  }
  lines.push("");

  const findings = safe.findings ?? [];
  lines.push(`## 浪费点（${findings.length} 条）`);
  lines.push("");
  if (findings.length === 0) {
    lines.push("（没有浪费点记录）");
  } else {
    lines.push("| # | 类型 | call site | 时间 | 金额影响 | 节省额 | 档位 | 置信 | 证据 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    findings.forEach((finding, index) => {
      const amount = formatUsdAdaptive(finding.costImpactUsd);
      const saving = finding.savingsUsd === undefined ? "—" : formatUsdAdaptive(finding.savingsUsd);
      const tier = finding.tier ?? "—";
      const confidence = finding.confidence ?? "—";
      lines.push(
        [
          "",
          String(index + 1),
          escapeMarkdownCell(finding.type),
          escapeMarkdownCell(finding.callSite),
          escapeMarkdownCell(finding.timestamp ?? "—"),
          amount,
          saving,
          escapeMarkdownCell(tier),
          escapeMarkdownCell(confidence),
          escapeMarkdownCell(finding.evidence ?? "—"),
          "",
        ].join(" | "),
      );
    });
  }
  lines.push("");

  if (safe.notes !== undefined && safe.notes.length > 0) {
    lines.push("## 备注");
    lines.push("");
    for (const note of safe.notes) lines.push(`- ${escapeMarkdownCell(note)}`);
    lines.push("");
  }

  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/** CSV 的列定义（表头即列名，顺序固定）。 */
export const CSV_COLUMNS = [
  "section",
  "name",
  "callSite",
  "timestamp",
  "amountUsd",
  "savingsUsd",
  "currency",
  "tier",
  "confidence",
  "evidence",
] as const;

/**
 * 渲染 CSV 报告。
 *
 * 结构：**一张表**，首行是表头；汇总行与 findings 行靠 `section` 列区分
 * （`summary` / `finding`），因此整份文件能被简单 split 解析。
 */
export function renderCsv(report: SpendReportData): string {
  const safe = sanitizeValue(report);
  const currency = safe.currency ?? "USD";
  const rows: string[][] = [CSV_COLUMNS.slice()];

  for (const row of summaryRows(safe)) {
    rows.push([
      "summary",
      row.label,
      "",
      "",
      row.amountUsd === undefined ? "" : formatAmountPlain(row.amountUsd),
      "",
      currency,
      "",
      "",
      "",
    ]);
  }
  if (safe.confirmedSavingsUsd !== undefined) {
    rows.push([
      "summary",
      "确定节省额",
      "",
      "",
      "",
      formatAmountPlain(safe.confirmedSavingsUsd),
      currency,
      "determined",
      "",
      `${COST_BASIS_LABEL}口径`,
    ]);
  }
  if (safe.potentialSavingsUsd !== undefined) {
    rows.push([
      "summary",
      "潜在节省额",
      "",
      "",
      "",
      formatAmountPlain(safe.potentialSavingsUsd),
      currency,
      "potential",
      "",
      `${COST_BASIS_LABEL}口径；potential，不可直接引用`,
    ]);
  }

  const compactionEntries = safe.compactionEntries ?? [];
  for (const entry of compactionEntries) {
    rows.push([
      "compaction",
      formatModelLabel(entry),
      "",
      entry.timestamp ?? "",
      formatAmountPlain(entry.amountUsd),
      "",
      currency,
      "",
      "",
      "上下文压缩（单列，不计入用量总额）",
    ]);
  }

  const findings = safe.findings ?? [];
  for (const finding of findings) {
    rows.push([
      "finding",
      finding.type,
      finding.callSite,
      finding.timestamp ?? "",
      formatAmountPlain(finding.costImpactUsd),
      finding.savingsUsd === undefined ? "" : formatAmountPlain(finding.savingsUsd),
      currency,
      finding.tier ?? "",
      finding.confidence ?? "",
      finding.evidence ?? "",
    ]);
  }

  return rows.map((row) => row.map((field) => escapeCsvField(field)).join(",")).join("\n") + "\n";
}

/**
 * 渲染 HTML 报告。
 *
 * 纯函数：所有动态文本都经 {@link escapeHtml} 转义，输出中不存在未转义的脚本片段。
 */
export function renderHtml(report: SpendReportData): string {
  const safe = sanitizeValue(report);
  const lines: string[] = [];

  lines.push("<!DOCTYPE html>");
  lines.push('<html lang="zh-CN">');
  lines.push("<head>");
  lines.push('<meta charset="utf-8">');
  lines.push("<title>pi-spendscope 报告</title>");
  lines.push("<style>");
  lines.push(
    "body{font-family:system-ui,-apple-system,\"Segoe UI\",sans-serif;margin:24px;color:#1b1b1f}",
  );
  lines.push("table{border-collapse:collapse;margin:8px 0 24px}");
  lines.push("th,td{border:1px solid #d0d0d8;padding:6px 10px;text-align:left;font-size:14px}");
  lines.push("th{background:#f3f3f7}");
  lines.push("caption{text-align:left;font-weight:600;padding:4px 0}");
  lines.push("</style>");
  lines.push("</head>");
  lines.push("<body>");
  lines.push("<h1>pi-spendscope 报告</h1>");
  lines.push(`<p class="meta">${escapeHtml(metaLine(safe))}</p>`);

  const rows = summaryRows(safe);
  lines.push("<table>");
  lines.push("<caption>花费汇总</caption>");
  lines.push("<thead><tr><th>项目</th><th>金额</th><th>次数</th></tr></thead>");
  lines.push("<tbody>");
  if (rows.length === 0) {
    lines.push('<tr><td colspan="3">（本次导出没有花费汇总数据）</td></tr>');
  } else {
    for (const row of rows) {
      const amount = row.amountUsd === undefined ? "—" : formatUsdAdaptive(row.amountUsd);
      const count = row.count === undefined ? "—" : String(row.count);
      lines.push(
        `<tr><td>${escapeHtml(row.label)}</td><td>${escapeHtml(amount)}</td><td>${escapeHtml(count)}</td></tr>`,
      );
    }
  }
  lines.push("</tbody>");
  lines.push("</table>");

  if (safe.confirmedSavingsUsd !== undefined || safe.potentialSavingsUsd !== undefined) {
    lines.push("<table>");
    lines.push("<caption>节省额</caption>");
    lines.push("<thead><tr><th>档位</th><th>金额</th><th>说明</th></tr></thead>");
    lines.push("<tbody>");
    if (safe.confirmedSavingsUsd !== undefined) {
      lines.push(
        `<tr><td>确定节省额</td><td>${escapeHtml(formatUsdAdaptive(safe.confirmedSavingsUsd))}</td><td>${escapeHtml(
          `${COST_BASIS_LABEL}口径`,
        )}</td></tr>`,
      );
    }
    if (safe.potentialSavingsUsd !== undefined) {
      lines.push(
        `<tr><td>潜在节省额</td><td>${escapeHtml(formatUsdAdaptive(safe.potentialSavingsUsd))}</td><td>${escapeHtml(
          `${COST_BASIS_LABEL}口径；potential，不可直接引用`,
        )}</td></tr>`,
      );
    }
    lines.push("</tbody>");
    lines.push("</table>");
  }

  const compactionEntries = safe.compactionEntries ?? [];
  lines.push("<table>");
  lines.push(`<caption>压缩条目（${compactionEntries.length} 条）</caption>`);
  lines.push("<thead><tr><th>时间</th><th>模型</th><th>金额</th></tr></thead>");
  lines.push("<tbody>");
  if (compactionEntries.length === 0) {
    lines.push('<tr><td colspan="3">（没有压缩记录）</td></tr>');
  } else {
    for (const entry of compactionEntries) {
      lines.push(
        `<tr><td>${escapeHtml(entry.timestamp ?? "—")}</td><td>${escapeHtml(
          formatModelLabel(entry),
        )}</td><td>${escapeHtml(formatUsdAdaptive(entry.amountUsd))}</td></tr>`,
      );
    }
  }
  lines.push("</tbody>");
  lines.push("</table>");

  const findings = safe.findings ?? [];
  lines.push("<table>");
  lines.push(`<caption>浪费点（${findings.length} 条）</caption>`);
  lines.push(
    "<thead><tr><th>#</th><th>类型</th><th>call site</th><th>时间</th><th>金额影响</th><th>节省额</th><th>档位</th><th>置信</th><th>证据</th></tr></thead>",
  );
  lines.push("<tbody>");
  if (findings.length === 0) {
    lines.push('<tr><td colspan="9">（没有浪费点记录）</td></tr>');
  } else {
    findings.forEach((finding, index) => {
      const saving = finding.savingsUsd === undefined ? "—" : formatUsdAdaptive(finding.savingsUsd);
      lines.push(
        [
          `<tr><td>${index + 1}</td>`,
          `<td>${escapeHtml(finding.type)}</td>`,
          `<td>${escapeHtml(finding.callSite)}</td>`,
          `<td>${escapeHtml(finding.timestamp ?? "—")}</td>`,
          `<td>${escapeHtml(formatUsdAdaptive(finding.costImpactUsd))}</td>`,
          `<td>${escapeHtml(saving)}</td>`,
          `<td>${escapeHtml(finding.tier ?? "—")}</td>`,
          `<td>${escapeHtml(finding.confidence ?? "—")}</td>`,
          `<td>${escapeHtml(finding.evidence ?? "—")}</td></tr>`,
        ].join(""),
      );
    });
  }
  lines.push("</tbody>");
  lines.push("</table>");

  if (safe.notes !== undefined && safe.notes.length > 0) {
    lines.push("<h2>备注</h2>");
    lines.push("<ul>");
    for (const note of safe.notes) lines.push(`<li>${escapeHtml(note)}</li>`);
    lines.push("</ul>");
  }

  lines.push("</body>");
  lines.push("</html>");
  return `${lines.join("\n")}\n`;
}

/** 导出格式。 */
export type ReportFormat = "md" | "csv" | "html";

/** exportReport 的选项。 */
export interface ExportReportOptions {
  /** 主格式（决定 `primaryPath`；给 `outDir` 时三种格式都会写盘）。 */
  format?: ReportFormat;
  /** 输出目录；缺省则**不写盘**（只返回渲染结果）。 */
  outDir?: string;
  /** 文件名前缀（默认 `spendscope-report`）。 */
  baseName?: string;
}

/** exportReport 的结果。 */
export interface ExportReportResult {
  /** 主格式。 */
  format: ReportFormat;
  /** Markdown 文件路径（写盘时才有）。 */
  mdPath?: string;
  /** CSV 文件路径（写盘时才有）。 */
  csvPath?: string;
  /** HTML 文件路径（写盘时才有）。 */
  htmlPath?: string;
  /** 主格式对应的文件路径（写盘时才有）。 */
  primaryPath?: string;
  /** 三种格式的渲染结果（始终存在）。 */
  contents: { md: string; csv: string; html: string };
}

/**
 * 导出报告。
 *
 * - 始终返回三种格式的渲染结果（`contents`）；
 * - 给 `outDir` 时把三份文件写进该目录（目录不存在则创建），
 *   文件名 `<baseName>.md` / `.csv` / `.html`；
 * - 写盘内容已脱敏（见 {@link sanitizeValue}）。
 */
export function exportReport(
  report: SpendReportData,
  options: ExportReportOptions = {},
): ExportReportResult {
  const format = options.format ?? "md";
  const contents = {
    md: renderMarkdown(report),
    csv: renderCsv(report),
    html: renderHtml(report),
  };

  const result: ExportReportResult = { format, contents };

  if (options.outDir === undefined) return result;

  const baseName = options.baseName ?? "spendscope-report";
  const outDir = options.outDir;
  mkdirSync(outDir, { recursive: true });

  const mdPath = join(outDir, `${baseName}.md`);
  const csvPath = join(outDir, `${baseName}.csv`);
  const htmlPath = join(outDir, `${baseName}.html`);
  writeFileSync(mdPath, contents.md, "utf8");
  writeFileSync(csvPath, contents.csv, "utf8");
  writeFileSync(htmlPath, contents.html, "utf8");

  result.mdPath = mdPath;
  result.csvPath = csvPath;
  result.htmlPath = htmlPath;
  result.primaryPath =
    format === "csv" ? csvPath : format === "html" ? htmlPath : mdPath;
  return result;
}
