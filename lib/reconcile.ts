/**
 * 对账层 —— 与 Pi footer 对账 + 子代理 / compaction 去重（纯函数）。
 *
 * 【两个口径必须分开看，勿混用】
 * - 展示口径（lib/ledger.ts 的 aggregate）：usage 桶与 compaction 桶分开统计，
 *   compaction 不混进 usage.totalCost；用于 `/spend` 的分层展示。
 * - 对账口径（本文件）：总额 = usage + compaction，与 Pi footer 一致。
 *   Pi 的 footer（`modes/interactive/components/footer.js` → `getSessionStats()`）
 *   把 usage 条目、assistant 消息、toolResult 用量以及 compaction / branch_summary
 *   的用量一起加进 `usageTotals.cost`，所以对账时必须把 compaction 合并进总额，
 *   否则插件与 footer 必然对不上。
 *   `aggregate()` 的既有语义不变，本文件只新增「对账口径」合计函数。
 *
 * 【去重规则：两条同时生效】
 * ① 同一 `(sessionId, messageId)` 只计一次（复用 lib/ledger.ts 的 `dedupKey`）。
 * ② 层级归属：子代理成本同时出现在父会话 transcript 与子会话文件，
 *    「遍历所有 session 文件求和」会双算。只要父会话 transcript 已经含子代理条目，
 *    子会话文件里的同一条目就不再计入。判定方式有两种，都可测：
 *    - 条目标记：
 *      · 父会话条目带 `childSessionId` → 它代表该子会话，父 transcript 已含子代理花费，
 *        该子会话文件里的条目整体不再计入；
 *      · 子会话条目带 `parentSessionId` → 该条目归属父会话，用父会话 id 参与去重键，
 *        父会话已有同 messageId 的条目时只计父会话那份（父 transcript 才是 Pi 记账口径），
 *        父会话没有对应条目时仍保留（宁可少去重也不丢金额）。
 *    - 子会话清单：子会话 id 出现在父会话的 `childSessionIds` 列表里 → 该子会话文件的条目不再计入。
 *
 *    【与 Pi footer 对齐的要点】Pi footer 只统计**当前会话**的条目
 *    （`sessionManager.getEntries()`），子代理是通过 `ctx.appendUsage()` 以
 *    `type:"usage"` 条目追加到**父会话**里的。因此：
 *    - 父会话里代表子代理的那条汇总条目 = footer 看到的金额 → 必须保留；
 *    - 子会话文件里的明细条目 = 同一笔钱的另一份记录 → 必须剔除；
 *    - 所以「父优先、子会话剔除」是与 footer 对齐的正确方向。
 *    若父会话记录的是**逐条明细**（而非汇总条目），可用 `parentSessionId` 标记做
 *    按 messageId 的归并；两种标记可同时使用。
 *
 * 【金额口径】一律「目录估算」（`cost.totalFromProvider=false`），不是供应商真实账单。
 *
 * 本文件不依赖 Pi 运行时，也不做任何 IO：会话视图与 footer 显示值都由调用方注入，
 * 因此可在无 Pi 环境下直接单测。
 */
import { dedupKey, type SpendEvent, type SpendEventKind } from "./ledger.ts";
import { formatUsdAdaptive } from "./money.ts";

/** 对账容差（USD）：`|delta| < 0.01` 视为与 Pi footer 一致（严格小于）。 */
export const RECONCILE_TOLERANCE_USD = 0.01;

/** 一条参与对账的条目（普通调用或上下文压缩）。 */
export interface ReconcileEntry {
  /** 条目所在会话 id。 */
  sessionId: string;
  /** 消息 id（去重键的后半段）。 */
  messageId: string;
  /** 条目类别：`usage`（普通调用）/ `compaction`（上下文压缩）。 */
  kind: SpendEventKind;
  /** 金额（USD，目录估算口径）。 */
  cost: number;
  /**
   * 层级归属标记（可选）：父会话 transcript 里的条目 → 它代表的子会话 id。
   * 出现该标记即表示父会话 transcript 已包含该子会话的花费，
   * 该子会话文件里的条目不再计入（避免双算）。
   */
  childSessionId?: string;
  /**
   * 层级归属标记（可选）：子会话文件里的条目 → 它归属的父会话 id。
   * 该条目用父会话 id 参与去重键：父会话 transcript 里已有同 messageId 的条目时只计一次，
   * 冲突时以**父会话那份**为准（父 transcript 才是 Pi 自己的记账口径）；
   * 父会话没有对应条目时仍然保留（宁可不去重也不丢金额）。
   */
  parentSessionId?: string;
}

/** 一个会话在对账时的视图（通常对应一个 session 文件）。 */
export interface ReconcileSession {
  /** 会话 id。 */
  sessionId: string;
  /**
   * 该会话 transcript 已包含的子会话 id（可选）。
   * 出现在列表里的子会话，其文件里的条目不再计入（父 transcript 已含子代理条目）。
   */
  childSessionIds?: string[];
  /** 该会话里的条目。 */
  entries: ReconcileEntry[];
}

/** 去重结果。 */
export interface DedupeOutcome {
  /** 去重后保留的条目。 */
  kept: ReconcileEntry[];
  /** 被去重规则或层级归属规则剔除的条目。 */
  dropped: ReconcileEntry[];
}

/** 分层合计：total 是对账口径（usage + compaction），两个分桶是展示口径。 */
export interface ReconcileTotals {
  /** 对账口径总额（= usage + compaction，与 Pi footer 同口径）。 */
  total: number;
  /** 普通调用合计（展示口径，不含压缩）。 */
  usageTotal: number;
  /** 上下文压缩合计（展示口径，单列）。 */
  compactionTotal: number;
}

/** 对账结果。 */
export interface ReconcileResult extends ReconcileTotals {
  /** Pi footer 显示值。 */
  footerTotal: number;
  /** 差额 = `total - footerTotal`（USD）。 */
  delta: number;
  /** `|delta| < tolerance` 为 true。 */
  withinTolerance: boolean;
  /** 一致 / 不一致。 */
  status: "match" | "mismatch";
  /** 容差（USD）。 */
  tolerance: number;
  /** 去重后计入的条目数。 */
  countedEntries: number;
  /** 被剔除的条目数。 */
  droppedEntries: number;
  currency: "USD";
  /** 金额口径标记：始终为「目录估算」。 */
  costBasis: "catalog-estimate";
}

/** 对账参数。 */
export interface ReconcileOptions {
  /** 容差（USD），缺省 `RECONCILE_TOLERANCE_USD`（0.01）。 */
  tolerance?: number;
}

function num(value: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * 把账本事件（lib/ledger.ts 的 SpendEvent）转成对账视图。
 *
 * 同一 sessionId 的事件归为一个会话；事件本身不携带层级归属信息，
 * 所以父/子关系需要调用方通过 `childSessionIds` 或条目标记补上。
 */
export function reconcileSessionsFromEvents(events: readonly SpendEvent[]): ReconcileSession[] {
  const bySession = new Map<string, ReconcileEntry[]>();
  for (const event of events) {
    const list = bySession.get(event.sessionId) ?? [];
    list.push({
      sessionId: event.sessionId,
      messageId: event.messageId,
      kind: event.kind,
      cost: num(event.cost?.total),
    });
    bySession.set(event.sessionId, list);
  }
  return [...bySession.entries()].map(([sessionId, entries]) => ({ sessionId, entries }));
}

/**
 * 去重（规则 ① + 规则 ②）。
 *
 * 规则 ①：同一 `(sessionId, messageId)` 只计一次 —— 去重键复用 `dedupKey`。
 * 规则 ②：层级归属 —— 父会话 transcript 已含子代理条目的子会话，其条目整体剔除；
 *         带 `parentSessionId` 的条目归属到父会话参与去重键，冲突时父会话那份优先
 *         （父 transcript 是 Pi 自己记账的口径，与 footer 对齐）。
 */
export function dedupeReconcileEntries(sessions: readonly ReconcileSession[]): DedupeOutcome {
  // 被父会话 transcript 覆盖的子会话（父 transcript 里已经含子代理条目）
  const coveredChildren = new Set<string>();
  for (const session of sessions) {
    for (const childId of session.childSessionIds ?? []) {
      if (typeof childId === "string" && childId.length > 0 && childId !== session.sessionId) {
        coveredChildren.add(childId);
      }
    }
    for (const entry of session.entries) {
      if (
        typeof entry.childSessionId === "string" &&
        entry.childSessionId.length > 0 &&
        entry.childSessionId !== session.sessionId
      ) {
        coveredChildren.add(entry.childSessionId);
      }
    }
  }

  const kept = new Map<string, ReconcileEntry>();
  const keptAuthority = new Map<string, number>();
  const dropped: ReconcileEntry[] = [];

  for (const session of sessions) {
    // 规则 ②：父会话 transcript 已含该子会话的条目 → 子会话文件里的条目不再计入
    const covered = coveredChildren.has(session.sessionId);
    for (const entry of session.entries) {
      if (covered) {
        dropped.push(entry);
        continue;
      }
      const owner = entry.parentSessionId ?? session.sessionId;
      const key = dedupKey({ sessionId: owner, messageId: entry.messageId });
      // 权威度：父会话原生条目 > 归属到父会话的副本（冲突时父会话那份优先）
      const authority = entry.parentSessionId ? 1 : 2;
      const previous = kept.get(key);
      if (previous === undefined) {
        kept.set(key, entry);
        keptAuthority.set(key, authority);
        continue;
      }
      if (authority > (keptAuthority.get(key) ?? 0)) {
        dropped.push(previous);
        kept.set(key, entry);
        keptAuthority.set(key, authority);
        continue;
      }
      dropped.push(entry);
    }
  }

  return { kept: [...kept.values()], dropped };
}

function totalsOf(entries: readonly ReconcileEntry[]): ReconcileTotals {
  let usageTotal = 0;
  let compactionTotal = 0;
  for (const entry of entries) {
    if (entry.kind === "compaction") {
      compactionTotal += num(entry.cost);
    } else {
      usageTotal += num(entry.cost);
    }
  }
  return { total: usageTotal + compactionTotal, usageTotal, compactionTotal };
}

/**
 * 分层合计（纯函数，不修改入参）。
 * `total` 是**对账口径**（usage + compaction，与 Pi footer 一致）；
 * `usageTotal` / `compactionTotal` 是**展示口径**的分桶（压缩单列）。
 */
export function reconcileTotals(sessions: readonly ReconcileSession[]): ReconcileTotals {
  return totalsOf(dedupeReconcileEntries(sessions).kept);
}

/**
 * 对账口径合计：usage + compaction（与 Pi footer 同口径）。
 *
 * 与 lib/ledger.ts 的 `aggregate()` 区别：`aggregate()` 是展示口径
 * （compaction 单列、不混进 usage.totalCost），本函数是**合并**口径，专供对账使用。
 */
export function reconcileTotal(sessions: readonly ReconcileSession[]): number {
  return reconcileTotals(sessions).total;
}

/**
 * 与 Pi footer 对账。
 *
 * @param sessions 参与对账的会话视图（同一时间窗、同一口径范围）。
 * @param footerTotal Pi footer 显示的花费（USD）。
 */
export function reconcile(
  sessions: readonly ReconcileSession[],
  footerTotal: number,
  options: ReconcileOptions = {},
): ReconcileResult {
  const { kept, dropped } = dedupeReconcileEntries(sessions);
  const totals = totalsOf(kept);
  const tolerance =
    typeof options.tolerance === "number" && Number.isFinite(options.tolerance)
      ? options.tolerance
      : RECONCILE_TOLERANCE_USD;
  const footer = num(footerTotal);
  const delta = totals.total - footer;
  const withinTolerance = Math.abs(delta) < tolerance;

  return {
    total: totals.total,
    usageTotal: totals.usageTotal,
    compactionTotal: totals.compactionTotal,
    footerTotal: footer,
    delta,
    withinTolerance,
    status: withinTolerance ? "match" : "mismatch",
    tolerance,
    countedEntries: kept.length,
    droppedEntries: dropped.length,
    currency: "USD",
    costBasis: "catalog-estimate",
  };
}

/**
 * 对账结果文案。
 *
 * 总额一行把压缩成本单列展示（`普通调用 $x + 压缩 $y`），
 * 差额超容差时明确报「不一致」，不静默通过。
 */
export function formatReconcileResult(result: ReconcileResult): string {
  const lines: string[] = ["pi-spendscope · 对账（目录估算）"];
  lines.push(
    `插件合计：${formatUsdAdaptive(result.total)}（普通调用 ${formatUsdAdaptive(result.usageTotal)} + 压缩 ${formatUsdAdaptive(result.compactionTotal)}）`,
  );
  lines.push(`Pi footer：${formatUsdAdaptive(result.footerTotal)}`);
  const verdict = result.withinTolerance
    ? `一致（容差 ${formatUsdAdaptive(result.tolerance)} 内）`
    : `不一致（超出容差 ${formatUsdAdaptive(result.tolerance)}）`;
  lines.push(`差额：${formatUsdAdaptive(result.delta)}（${verdict}）`);
  return lines.join("\n");
}
