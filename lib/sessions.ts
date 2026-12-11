/**
 * 会话文件采集层 —— 扫描 Pi 会话目录、解析 JSONL、标注父子关系（只读）。
 *
 * 【为什么需要这一层】
 * Pi 的会话文件已经把成本数据落盘了（见 docs/02-Pi-扩展能力与数据落盘.md §1）：
 * `~/.pi/agent/sessions/<cwd 转义>/<timestamp>_<sessionId>.jsonl`，每行一个 JSON 条目。
 * 条目类型（Pi 1.8.0 `core/session-manager.d.ts`）：
 *   session / message / model_change / thinking_level_change / usage / compaction /
 *   branch_summary / custom / custom_message / context_edit / label / session_info。
 *
 * 【最大正确性风险：子代理成本双算】
 * 子代理的成本同时出现在「父会话 transcript」与「子会话文件」里，
 * 「遍历所有 session 文件求和」会算两遍。本模块的做法：
 *   1. 父子关系来自会话 header 的 `parentSession`（父会话文件路径）
 *      与目录布局（`<父会话文件 stem>/<子会话 id>/run-0/session.jsonl`）；
 *   2. 父会话 transcript 里若已有**聚合 usage 条目**（`type:"usage"`，Pi 的
 *      `appendUsage()`，典型是子代理消耗），且聚合金额 ≥ 子会话合计 − 容差，
 *      则判定「父 transcript 已含子代理花费」→ 该子会话条目**整体剔除**；
 *      父 transcript 没有聚合条目时，子会话条目**保留**（宁可少去重也不丢金额）；
 *   3. 子会话条目带 `parentSessionId` 参与去重键，父 transcript 已有同 messageId 的
 *      条目时只计父会话那份（父 transcript 才是 Pi 自己的记账口径，与 footer 对齐）。
 * 判定结果通过 `lib/reconcile.ts` 的层级归属规则落地
 * （父会话视图带 `childSessionIds` → 子会话条目整体剔除）。
 *
 * 【金额口径】一律「目录估算」（`cost.totalFromProvider=false`），不是供应商真实账单。
 *
 * 【安全】本模块只读：不写、不删、不改会话目录里的任何文件，也不读 `~/.pi/agent/auth.json`。
 *
 * 【IO 与纯函数分离】`scanSessionFiles` / `parseSessionFile` / `collectReconcileInput`
 * 负责 IO；`buildSessionIndex` 是纯函数（入参 → 索引与对账视图），可直接单测。
 */
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { RECONCILE_TOLERANCE_USD, type ReconcileEntry, type ReconcileSession } from "./reconcile.ts";
import { filterSessionsByCwd, type CwdScopeOptions } from "./scope.ts";

/** 会话目录环境变量名（测试 / 多项目场景注入用）。 */
export const SESSIONS_DIR_ENV = "PI_SPENDSCOPE_SESSIONS_DIR";

/** footer 值注入环境变量名（宿主或测试注入 Pi footer 显示值；读不到时对账会被跳过）。 */
export const FOOTER_TOTAL_ENV = "PI_SPENDSCOPE_FOOTER_TOTAL";

/** 会话 token 用量（只保留账本关心的四类 + 总数）。 */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens?: number;
}

/** 会话金额明细（USD，目录估算口径）。 */
export interface SessionCost {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** false = 目录估算；true = 供应商真实账单。本插件只按 false 口径记账。 */
  totalFromProvider?: boolean;
}

/** 条目类别：`usage`（模型调用）/ `compaction`（上下文压缩、分支摘要）。 */
export type SessionEntryKind = "usage" | "compaction";

/** 会话里的一条带用量的条目。 */
export interface SessionEntry {
  /** 条目 id（去重键的后半段）。 */
  messageId: string;
  /** 消息角色（assistant / toolResult / usage / compaction …）。 */
  role: string;
  /** 金额类别。 */
  kind: SessionEntryKind;
  /** token 用量。 */
  usage?: SessionUsage;
  /** 金额（目录估算口径）。 */
  cost?: SessionCost;
  /** ISO 时间戳。 */
  timestamp?: string;
  provider?: string;
  model?: string;
  /** 聚合条目（`type:"usage"`）：父会话用它代表子会话的花费。 */
  aggregated?: boolean;
  /** 该条目代表的子会话 id（显式标记）。 */
  childSessionId?: string;
  /** 该条目归属的父会话 id（子会话文件里的条目）。 */
  parentSessionId?: string;
}

/** 解析出来的一个会话（通常对应一个 session 文件）。 */
export interface ParsedSession {
  /** 会话 id（来自 header；解析不到时为空串）。 */
  sessionId: string;
  /** 会话工作目录（来自 header）。 */
  cwd?: string;
  /** 最后一次 `model_change` 的模型 id。 */
  model?: string;
  /** 最后一次 `model_change` 的 provider。 */
  provider?: string;
  /** 会话文件路径。 */
  file?: string;
  /** 父会话文件路径（header 的 `parentSession`）。 */
  parentSessionFile?: string;
  /** 会话创建时间。 */
  timestamp?: string;
  /** 带用量的条目。 */
  entries: SessionEntry[];
}

/** 会话索引（父子关系 + 对账视图）。 */
export interface SessionIndex {
  /** 参与索引的会话。 */
  sessions: ParsedSession[];
  /** 会话 id → 会话。 */
  bySessionId: Map<string, ParsedSession>;
  /** 子会话 id → 父会话 id。 */
  parentByChild: Map<string, string>;
  /** 父会话 id → 子会话 id 列表。 */
  childrenByParent: Map<string, string[]>;
  /** 父会话 id → 「父 transcript 已含其花费」的子会话 id 列表（这些子会话条目不再计入）。 */
  coveredChildren: Map<string, string[]>;
  /** 对账视图（可直接喂给 lib/reconcile.ts）。 */
  reconcileSessions: ReconcileSession[];
}

/** 对账输入。 */
export interface ReconcileInput {
  /** 扫描的会话目录。 */
  dir: string;
  /** 扫到的会话文件路径。 */
  files: string[];
  /** 对账视图（父优先 / 子会话去重后）。 */
  sessions: ReconcileSession[];
  /** 会话索引（父子关系明细）。 */
  index: SessionIndex;
  /** Pi footer 显示值；读不到时为 undefined（对账会被跳过）。 */
  footerTotal?: number;
  /** footer 值的来源。 */
  footerSource: "explicit" | "env" | "unavailable";
}

/** `collectReconcileInput` 的可选参数。 */
export interface CollectReconcileOptions {
  /** 环境变量来源（默认 process.env）。 */
  env?: Record<string, string | undefined>;
  /** 直接注入 footer 值（优先于环境变量）。 */
  footerTotal?: number;
}

/**
 * `collectReconcileInputScoped` 的可选参数。
 *
 * 【为什么需要它：真机 P0 缺陷】`collectReconcileInput` 扫描会话目录下的**全部**会话
 * 且不按 cwd 过滤：独立目录实测把全机 61 个会话的钱算成「插件总额 $10.61」
 * （本目录真实花费只有 $0.0042）。会话目录 ≠ 项目目录，对账必须收敛到当前 cwd。
 */
export interface CollectReconcileScopedOptions extends CollectReconcileOptions, CwdScopeOptions {
  /** 目标工作目录：只统计该 cwd 下的会话（缺省 = 不过滤，保持既有行为）。 */
  cwd?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 规范化 token 用量（缺省 / 非法值按 0 处理）。 */
export function normalizeSessionUsage(raw: unknown): SessionUsage {
  if (!isRecord(raw)) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const usage: SessionUsage = {
    input: num(raw.input),
    output: num(raw.output),
    cacheRead: num(raw.cacheRead),
    cacheWrite: num(raw.cacheWrite),
  };
  const totalTokens = num(raw.totalTokens);
  if (totalTokens > 0) usage.totalTokens = totalTokens;
  return usage;
}

/** 规范化金额（total 缺省时由四项之和推导）。 */
export function normalizeSessionCost(raw: unknown): SessionCost {
  if (!isRecord(raw)) return { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const input = num(raw.input);
  const output = num(raw.output);
  const cacheRead = num(raw.cacheRead);
  const cacheWrite = num(raw.cacheWrite);
  const total =
    typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : input + output + cacheRead + cacheWrite;
  const cost: SessionCost = { total, input, output, cacheRead, cacheWrite };
  if (raw.totalFromProvider !== undefined) cost.totalFromProvider = raw.totalFromProvider === true;
  return cost;
}

/**
 * 取出条目里显式标注的子会话 id。
 *
 * Pi 1.8.0 的 `UsageEntry` 没有子会话字段，但宿主 / 其它扩展可能带上
 * `childSessionId` / `childSession` / `childSessionIds`（显式标记优先于启发式判定）。
 */
export function extractChildSessionIds(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const out: string[] = [];
  const push = (value: unknown): void => {
    const id = str(value);
    if (id && !out.includes(id)) out.push(id);
  };
  const data = isRecord(raw.data) ? raw.data : undefined;
  for (const source of [raw, data]) {
    if (!source) continue;
    push(source.childSessionId);
    push(source.childSession);
    if (isRecord(source.childSession)) push(source.childSession.id);
    if (Array.isArray(source.childSessionIds)) {
      for (const value of source.childSessionIds) push(value);
    }
  }
  return out;
}

/** 归一化路径（用于比较父子会话文件路径）。 */
function normalizePath(file: string): string {
  const resolved = path.resolve(file).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 文件里是否含会话 header（`type:"session"`）。 */
function hasSessionHeader(content: string): boolean {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isRecord(parsed) && parsed.type === "session") return true;
  }
  return false;
}

function walkJsonl(dir: string, out: string[]): void {
  let items: import("node:fs").Dirent[];
  try {
    items = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      walkJsonl(full, out);
      continue;
    }
    if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (hasSessionHeader(content)) out.push(full);
  }
}

/**
 * 列出目录下的会话文件（递归、只读）。
 *
 * 判定标准：`.jsonl` 文件里含 `type:"session"` 的 header 行。
 * 这样 `subagent-artifacts/*_transcript.jsonl`（不是 Pi 会话文件）会被排除。
 */
export function scanSessionFiles(dir: string): string[] {
  const out: string[] = [];
  walkJsonl(dir, out);
  out.sort();
  return out;
}

/** 取会话文件里的模型信息（最后一次 `model_change`）。 */
function readModelChange(obj: Record<string, unknown>, session: ParsedSession): void {
  const model = str(obj.modelId);
  if (model) session.model = model;
  const provider = str(obj.provider);
  if (provider) session.provider = provider;
}

/**
 * 解析一个会话文件（JSONL）。
 *
 * 容错：坏行跳过、未知 type 忽略、缺字段用默认值（不会抛错）。
 */
export function parseSessionFile(file: string): ParsedSession {
  const session: ParsedSession = { sessionId: "", entries: [], file };
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return session;
  }
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // 坏行跳过
    }
    if (!isRecord(parsed)) continue;
    const type = typeof parsed.type === "string" ? parsed.type : "";
    switch (type) {
      case "session": {
        const id = str(parsed.id);
        if (id) session.sessionId = id;
        const cwd = str(parsed.cwd);
        if (cwd) session.cwd = cwd;
        const timestamp = str(parsed.timestamp);
        if (timestamp) session.timestamp = timestamp;
        const parentSession = str(parsed.parentSession);
        if (parentSession) session.parentSessionFile = parentSession;
        break;
      }
      case "model_change": {
        readModelChange(parsed, session);
        break;
      }
      case "message": {
        const message = isRecord(parsed.message) ? parsed.message : undefined;
        if (!message || !isRecord(message.usage)) break;
        session.entries.push(
          buildEntry(parsed, message.usage, "usage", str(message.role) ?? "assistant", index, message),
        );
        break;
      }
      case "usage": {
        if (!isRecord(parsed.usage)) break;
        const entry = buildEntry(parsed, parsed.usage, "usage", "usage", index);
        entry.aggregated = true;
        const childIds = extractChildSessionIds(parsed);
        if (childIds.length > 0) entry.childSessionId = childIds[0];
        session.entries.push(entry);
        break;
      }
      case "compaction":
      case "branch_summary": {
        if (!isRecord(parsed.usage)) break;
        session.entries.push(buildEntry(parsed, parsed.usage, "compaction", type, index));
        break;
      }
      default:
        break; // 未知 type 忽略
    }
  }
  return session;
}

/** 构造一条会话条目。 */
function buildEntry(
  obj: Record<string, unknown>,
  usageSource: Record<string, unknown>,
  kind: SessionEntryKind,
  role: string,
  lineIndex: number,
  meta?: Record<string, unknown>,
): SessionEntry {
  const messageId = str(obj.id) ?? `line:${lineIndex}`;
  const entry: SessionEntry = {
    messageId,
    role,
    kind,
    usage: normalizeSessionUsage(usageSource),
    cost: normalizeSessionCost(usageSource.cost),
  };
  const timestamp = str(obj.timestamp);
  if (timestamp) entry.timestamp = timestamp;
  const provider = str(obj.provider) ?? str(meta?.provider);
  if (provider) entry.provider = provider;
  const model = str(obj.model) ?? str(obj.modelId) ?? str(meta?.model);
  if (model) entry.model = model;
  return entry;
}

/** 从父会话文件路径推导父会话 id（`<timestamp>_<sessionId>.jsonl` → `<sessionId>`）。 */
function sessionIdFromFile(file: string): string {
  const base = path.basename(file).replace(/\.jsonl$/i, "");
  const underscore = base.indexOf("_");
  return underscore >= 0 ? base.slice(underscore + 1) : base;
}

/** 会话文件名去掉扩展名（`<timestamp>_<sessionId>`）。 */
function stemOf(file: string): string {
  return path.basename(file).replace(/\.jsonl$/i, "");
}

/**
 * 解析会话的父会话。
 *
 * 优先级：
 * ① header 的 `parentSession`（父会话文件路径）精确匹配；
 * ② 目录布局：`<父会话文件 stem>/<子会话 id>/run-0/session.jsonl`
 *    → 祖先目录名命中已知会话文件的 stem；
 * ③ 按文件名推导（`<timestamp>_<sessionId>.jsonl` → `<sessionId>`）。
 */
function resolveParent(
  session: ParsedSession,
  byFile: Map<string, ParsedSession>,
  bySessionId: Map<string, ParsedSession>,
  byStem: Map<string, ParsedSession>,
): ParsedSession | undefined {
  const isOther = (candidate: ParsedSession | undefined): boolean =>
    candidate !== undefined && candidate.sessionId !== session.sessionId;
  if (session.parentSessionFile) {
    const hit = byFile.get(normalizePath(session.parentSessionFile));
    if (isOther(hit)) return hit;
    const derived = sessionIdFromFile(session.parentSessionFile);
    const known = bySessionId.get(derived);
    if (isOther(known)) return known;
    const stemHit = byStem.get(stemOf(session.parentSessionFile));
    if (isOther(stemHit)) return stemHit;
  }
  if (session.file) {
    let dir = path.dirname(session.file);
    for (;;) {
      const stemHit = byStem.get(path.basename(dir));
      if (isOther(stemHit)) return stemHit;
      const parentDir = path.dirname(dir);
      if (parentDir === dir) break;
      dir = parentDir;
    }
  }
  return undefined;
}

/** 条目金额合计。 */
function totalOf(entries: readonly SessionEntry[]): number {
  let total = 0;
  for (const entry of entries) total += num(entry.cost?.total);
  return total;
}

/**
 * 会话 id 兜底推导（header 缺 id 时用）。
 *
 * - `<timestamp>_<sessionId>.jsonl` → `<sessionId>`；
 * - 子会话布局 `<父会话文件 stem>/<子会话 id>/run-0/session.jsonl` → `<子会话 id>`。
 */
export function deriveSessionId(file: string): string {
  const base = path.basename(file).replace(/\.jsonl$/i, "");
  if (base.toLowerCase() === "session") {
    const runDir = path.basename(path.dirname(file));
    if (/^run-\d+$/i.test(runDir)) {
      const idDir = path.basename(path.dirname(path.dirname(file)));
      if (idDir.length > 0) return idDir;
    }
    return base;
  }
  const underscore = base.indexOf("_");
  return underscore >= 0 ? base.slice(underscore + 1) : base;
}

/**
 * 建立会话索引：父子关系 + 「父 transcript 已含子代理花费」的判定 + 对账视图。
 *
 * 纯函数：同一个入参总得到同一个结果。
 */
export function buildSessionIndex(sessions: readonly ParsedSession[]): SessionIndex {
  const list = [...sessions];
  const bySessionId = new Map<string, ParsedSession>();
  const byFile = new Map<string, ParsedSession>();
  const byStem = new Map<string, ParsedSession>();
  for (const session of list) {
    if (session.sessionId && !bySessionId.has(session.sessionId)) bySessionId.set(session.sessionId, session);
    if (session.file) {
      byFile.set(normalizePath(session.file), session);
      const stem = stemOf(session.file);
      if (!byStem.has(stem)) byStem.set(stem, session);
    }
  }

  const parentByChild = new Map<string, string>();
  const childrenByParent = new Map<string, string[]>();
  for (const session of list) {
    const parent = resolveParent(session, byFile, bySessionId, byStem);
    if (!parent || parent.sessionId === session.sessionId) continue;
    parentByChild.set(session.sessionId, parent.sessionId);
    const children = childrenByParent.get(parent.sessionId) ?? [];
    if (!children.includes(session.sessionId)) children.push(session.sessionId);
    childrenByParent.set(parent.sessionId, children);
  }

  // 判定「父 transcript 已含子代理花费」的子会话
  const coveredChildren = new Map<string, string[]>();
  for (const [parentId, childIds] of childrenByParent) {
    const parent = bySessionId.get(parentId);
    if (!parent) continue;
    const covered: string[] = [];
    // ① 显式标记：父会话条目上的 childSessionId
    for (const entry of parent.entries) {
      if (entry.childSessionId && childIds.includes(entry.childSessionId) && !covered.includes(entry.childSessionId)) {
        covered.push(entry.childSessionId);
      }
    }
    // ② 启发式：父会话 transcript 含聚合 usage 条目，且聚合金额 ≥ 子会话合计 − 容差
    if (covered.length < childIds.length) {
      const aggregatedTotal = totalOf(parent.entries.filter((entry) => entry.aggregated === true));
      const childrenTotal = totalOf(
        childIds.flatMap((childId) => bySessionId.get(childId)?.entries ?? []),
      );
      if (aggregatedTotal > 0 && aggregatedTotal >= childrenTotal - RECONCILE_TOLERANCE_USD) {
        for (const childId of childIds) {
          if (!covered.includes(childId)) covered.push(childId);
        }
      }
    }
    if (covered.length > 0) coveredChildren.set(parentId, covered);
  }

  // ③ 传播：被剔除的子会话，其下级子会话同样不再计入
  let changed = true;
  while (changed) {
    changed = false;
    for (const [parentId, childIds] of childrenByParent) {
      const parentCovered = coveredChildren.get(parentId);
      if (!parentCovered || parentCovered.length === 0) continue;
      const target = coveredChildren.get(parentId) ?? [];
      for (const childId of childIds) {
        if (target.includes(childId)) continue;
        target.push(childId);
        changed = true;
      }
      coveredChildren.set(parentId, target);
    }
  }

  const reconcileSessions: ReconcileSession[] = list.map((session) => {
    const parentId = parentByChild.get(session.sessionId);
    const entries: ReconcileEntry[] = session.entries.map((entry) => {
      const mapped: ReconcileEntry = {
        sessionId: session.sessionId,
        messageId: entry.messageId,
        kind: entry.kind,
        cost: num(entry.cost?.total),
      };
      if (entry.childSessionId) mapped.childSessionId = entry.childSessionId;
      if (parentId) mapped.parentSessionId = parentId;
      return mapped;
    });
    const view: ReconcileSession = { sessionId: session.sessionId, entries };
    const covered = coveredChildren.get(session.sessionId);
    if (covered && covered.length > 0) view.childSessionIds = [...covered];
    return view;
  });

  return { sessions: list, bySessionId, parentByChild, childrenByParent, coveredChildren, reconcileSessions };
}

/** 解析 footer 值（显式注入优先，其次环境变量）。 */
function resolveFooterTotal(
  options: CollectReconcileOptions,
): { footerTotal?: number; footerSource: ReconcileInput["footerSource"] } {
  if (typeof options.footerTotal === "number" && Number.isFinite(options.footerTotal)) {
    return { footerTotal: options.footerTotal, footerSource: "explicit" };
  }
  const raw = options.env?.[FOOTER_TOTAL_ENV];
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return { footerTotal: parsed, footerSource: "env" };
  }
  return { footerSource: "unavailable" };
}

/**
 * 采集对账输入：扫描会话目录 → 解析 → 归组 → 组装 `ReconcileSession[]` + footer 值。
 *
 * footer 值来源：显式注入 → 环境变量 `PI_SPENDSCOPE_FOOTER_TOTAL` → 都没有则
 * `footerTotal` 为 undefined（调用方必须说明「footer 值不可得，已跳过对账」）。
 */
export function collectReconcileInput(
  dir: string,
  options: CollectReconcileOptions = {},
): ReconcileInput {
  const files = scanSessionFiles(dir);
  const sessions: ParsedSession[] = [];
  for (const file of files) {
    const parsed = parseSessionFile(file);
    if (parsed.sessionId.length === 0) parsed.sessionId = deriveSessionId(file);
    if (parsed.sessionId.length > 0) sessions.push(parsed);
  }
  const index = buildSessionIndex(sessions);
  const { footerTotal, footerSource } = resolveFooterTotal(options);
  return { dir, files, sessions: index.reconcileSessions, index, footerTotal, footerSource };
}

/**
 * 采集「限定 cwd 范围」的对账输入：`collectReconcileInput` + 按 cwd 过滤。
 *
 * 【与 `collectReconcileInput` 的关系】后者保持原样（向后兼容、默认不过滤）；
 * 本函数是新增的便捷封装，只在结果上叠加一层 cwd 过滤，不改 `collectReconcileInput` 本身。
 *
 * 过滤依据：会话文件首行 `type:"session"` 的 `cwd` 字段（`ParsedSession.cwd`）。
 * - cwd 比较大小写不敏感、路径分隔符归一化、忽略末尾斜杠（见 lib/scope.ts）；
 * - 没有 cwd 信息的会话默认**保留**（老版本会话文件，不静默丢数据），
 *   `strictCwd: true` 时排除；
 * - 过滤后重新构建会话索引（父子关系与子代理去重在过滤后的集合上重新判定）。
 */
export function collectReconcileInputScoped(
  dir: string,
  options: CollectReconcileScopedOptions = {},
): ReconcileInput {
  const collected = collectReconcileInput(dir, { env: options.env, footerTotal: options.footerTotal });
  const kept = filterSessionsByCwd(collected.index.sessions, options.cwd, { strictCwd: options.strictCwd });
  if (kept.length === collected.index.sessions.length) return collected;
  const index = buildSessionIndex(kept);
  // 被剔除会话对应的文件不再列入 `files`；无法解析成会话的文件（无 sessionId）原样保留。
  const droppedFiles = new Set(
    collected.index.sessions
      .filter((session) => !kept.includes(session))
      .map((session) => session.file)
      .filter((file): file is string => Boolean(file)),
  );
  return {
    dir: collected.dir,
    files: collected.files.filter((file) => !droppedFiles.has(file)),
    sessions: index.reconcileSessions,
    index,
    footerTotal: collected.footerTotal,
    footerSource: collected.footerSource,
  };
}

/** 会话目录：环境变量 `PI_SPENDSCOPE_SESSIONS_DIR` → 缺省 `~/.pi/agent/sessions`。 */
export function resolveSessionsDir(env: Record<string, string | undefined> = process.env): string {
  const configured = str(env?.[SESSIONS_DIR_ENV]);
  if (configured) return configured;
  return path.join(os.homedir(), ".pi", "agent", "sessions");
}
