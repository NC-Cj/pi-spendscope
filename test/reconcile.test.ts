/**
 * T-004 对账自检：与 Pi footer 对账 + 子代理 / compaction 去重。
 * 运行：node --test test/reconcile.test.ts
 *
 * 覆盖：
 * 1) 父会话含子代理 usage + 独立子会话文件 → 合计只计一次（两种判定各一）；
 * 2) compaction 计入对账总额但展示层仍单列；
 * 3) 与 footer 的差额在容差内 → 一致；
 * 4) 差额超容差 → 报不一致（不静默通过）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RECONCILE_TOLERANCE_USD,
  dedupeReconcileEntries,
  formatReconcileResult,
  reconcile,
  reconcileSessionsFromEvents,
  reconcileTotal,
  reconcileTotals,
  type ReconcileEntry,
  type ReconcileSession,
} from "../lib/reconcile.ts";
import { runReconcileCommand } from "../commands/reconcile.ts";

/** 造一条参与对账的条目。 */
function entry(overrides: Partial<ReconcileEntry> = {}): ReconcileEntry {
  return {
    sessionId: "sess-parent",
    messageId: "msg-1",
    kind: "usage",
    cost: 0.1,
    ...overrides,
  };
}

/** 造一个会话视图。 */
function session(
  sessionId: string,
  entries: ReconcileEntry[],
  overrides: Partial<ReconcileSession> = {},
): ReconcileSession {
  return { sessionId, entries, ...overrides };
}

test("规则 ①：同一 (sessionId, messageId) 只计一次", () => {
  const sessions = [
    session("sess-parent", [
      entry({ messageId: "msg-1", cost: 0.2 }),
      entry({ messageId: "msg-1", cost: 0.2 }),
    ]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.dropped.length, 1);
  assert.equal(reconcileTotal(sessions), 0.2);
});

test("规则 ②（childSessionIds 列表）：父会话已含子代理条目 → 子会话文件不重复计入", () => {
  // 父会话 transcript 里已有子代理的花费（0.30），子会话文件里也有同一次调用的条目。
  const sessions = [
    session(
      "sess-parent",
      [entry({ sessionId: "sess-parent", messageId: "msg-parent-subagent", cost: 0.3 })],
      { childSessionIds: ["sess-child"] },
    ),
    session("sess-child", [entry({ sessionId: "sess-child", messageId: "msg-child", cost: 0.3 })]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.dropped.length, 1);
  // 合计只算一次：0.30（父会话那份），不是 0.60
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("规则 ②（childSessionId 条目标记）：父条目标记子会话 → 子会话条目不重复计入", () => {
  const sessions = [
    session("sess-parent", [
      entry({
        sessionId: "sess-parent",
        messageId: "msg-parent-subagent",
        cost: 0.3,
        childSessionId: "sess-child",
      }),
    ]),
    session("sess-child", [entry({ sessionId: "sess-child", messageId: "msg-child", cost: 0.3 })]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.dropped.length, 1);
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("规则 ②（parentSessionId 条目标记）：子条目归属父会话后按 (父会话, messageId) 去重", () => {
  const sessions = [
    session("sess-parent", [entry({ sessionId: "sess-parent", messageId: "msg-1", cost: 0.3 })]),
    session("sess-child", [
      entry({
        sessionId: "sess-child",
        messageId: "msg-1",
        cost: 0.3,
        parentSessionId: "sess-parent",
      }),
    ]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.dropped.length, 1);
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("父子两份同 messageId 时以父会话那份为准（父 transcript 是 Pi 记账口径）", () => {
  const sessions = [
    session("sess-parent", [entry({ sessionId: "sess-parent", messageId: "msg-1", cost: 0.3 })]),
    session("sess-child", [
      entry({
        sessionId: "sess-child",
        messageId: "msg-1",
        cost: 0.42,
        parentSessionId: "sess-parent",
      }),
    ]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.kept[0].sessionId, "sess-parent");
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("父子两份同 messageId 时以父会话那份为准（与传入顺序无关）", () => {
  const sessions = [
    session("sess-child", [
      entry({
        sessionId: "sess-child",
        messageId: "msg-1",
        cost: 0.42,
        parentSessionId: "sess-parent",
      }),
    ]),
    session("sess-parent", [entry({ sessionId: "sess-parent", messageId: "msg-1", cost: 0.3 })]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.kept[0].sessionId, "sess-parent");
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("规则 ②（两种标记同时使用）：childSessionIds + parentSessionId → 仍只计一次", () => {
  const sessions = [
    session(
      "sess-parent",
      [
        entry({
          sessionId: "sess-parent",
          messageId: "msg-parent-subagent",
          cost: 0.3,
          childSessionId: "sess-child",
        }),
      ],
      { childSessionIds: ["sess-child"] },
    ),
    session("sess-child", [
      entry({
        sessionId: "sess-child",
        messageId: "msg-parent-subagent",
        cost: 0.3,
        parentSessionId: "sess-parent",
      }),
      entry({
        sessionId: "sess-child",
        messageId: "msg-child-only",
        cost: 0.05,
        parentSessionId: "sess-parent",
      }),
    ]),
  ];

  const outcome = dedupeReconcileEntries(sessions);
  // 子会话文件整体不计入（父会话 transcript 已含子代理花费）
  assert.equal(outcome.kept.length, 1);
  assert.equal(outcome.kept[0].sessionId, "sess-parent");
  assert.equal(reconcileTotal(sessions), 0.3);
});

test("真实 Pi 样本：父会话 footer 口径（普通调用 + 压缩 + 子代理汇总）与插件合计误差为 0", () => {
  // 父会话 transcript：普通调用 0.10、compaction 0.05、子代理汇总条目 0.30
  // 子会话文件：子代理自己的普通调用 0.20 + 0.10（同一笔钱的另一份记录）
  const sessions = [
    session(
      "sess-parent",
      [
        entry({ sessionId: "sess-parent", messageId: "msg-a", kind: "usage", cost: 0.1 }),
        entry({
          sessionId: "sess-parent",
          messageId: "compact:abc",
          kind: "compaction",
          cost: 0.05,
        }),
        entry({
          sessionId: "sess-parent",
          messageId: "usage:sub",
          kind: "usage",
          cost: 0.3,
          childSessionId: "sess-child",
        }),
      ],
      { childSessionIds: ["sess-child"] },
    ),
    session("sess-child", [
      entry({ sessionId: "sess-child", messageId: "msg-c1", kind: "usage", cost: 0.2 }),
      entry({ sessionId: "sess-child", messageId: "msg-c2", kind: "usage", cost: 0.1 }),
    ]),
  ];

  // Pi footer（getSessionStats 口径：usage 条目 + compaction + 子代理汇总）= 0.45
  const result = reconcile(sessions, 0.45);
  assert.equal(result.total, 0.45);
  assert.equal(result.delta, 0);
  assert.equal(result.status, "match");
  assert.equal(result.usageTotal, 0.4);
  assert.equal(result.compactionTotal, 0.05);
});

test("账本事件可直接转成对账视图（同一 sessionId 归为一个会话）", () => {
  const events = [
    {
      kind: "usage" as const,
      sessionId: "sess-parent",
      messageId: "msg-1",
      ts: "2026-12-10T00:00:00.000Z",
      provider: "p",
      model: "m",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      cost: { total: 0.25, input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
      currency: "USD",
    },
    {
      kind: "compaction" as const,
      sessionId: "sess-parent",
      messageId: "compact:abc",
      ts: "2026-12-10T00:01:00.000Z",
      provider: "p",
      model: "m",
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: { total: 0.5, input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0 },
      currency: "USD",
    },
  ];

  const sessions = reconcileSessionsFromEvents(events);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, "sess-parent");
  assert.equal(sessions[0].entries.length, 2);
  // 对账口径：usage + compaction 合并
  assert.equal(reconcileTotal(sessions), 0.75);
  // 展示口径：压缩单列
  assert.equal(reconcileTotals(sessions).compactionTotal, 0.5);
});

test("compaction 计入对账总额，但展示层仍单列", () => {
  const sessions = [
    session("sess-parent", [
      entry({ messageId: "msg-1", kind: "usage", cost: 0.25 }),
      entry({ messageId: "compact:abc", kind: "compaction", cost: 0.5 }),
    ]),
  ];

  const totals = reconcileTotals(sessions);
  // 对账口径（与 footer 一致）：usage + compaction 合并
  assert.equal(totals.total, 0.75);
  // 展示口径：压缩单列，不混进普通调用
  assert.equal(totals.usageTotal, 0.25);
  assert.equal(totals.compactionTotal, 0.5);
  assert.equal(reconcileTotal(sessions), 0.75);
});

test("与 footer 差额在容差内 → 一致（误差 0.00 级别）", () => {
  const sessions = [
    session("sess-parent", [
      entry({ messageId: "msg-1", kind: "usage", cost: 0.25 }),
      entry({ messageId: "compact:abc", kind: "compaction", cost: 0.5 }),
    ]),
  ];

  const result = reconcile(sessions, 0.75);
  assert.equal(result.delta, 0);
  assert.equal(result.withinTolerance, true);
  assert.equal(result.status, "match");
  assert.equal(result.tolerance, RECONCILE_TOLERANCE_USD);
  assert.equal(result.costBasis, "catalog-estimate");
  assert.equal(result.currency, "USD");
});

test("与 footer 差额在容差内（舍入级误差 0.005）→ 仍判一致", () => {
  const sessions = [session("sess-parent", [entry({ cost: 1.0 })])];
  const result = reconcile(sessions, 1.005);
  // 浮点误差下 delta 约等于 -0.005
  assert.ok(Math.abs(result.delta + 0.005) < 1e-9, `delta=${result.delta}`);
  assert.equal(result.withinTolerance, true);
  assert.equal(result.status, "match");
});

test("与 footer 差额超容差 → 报不一致（不静默通过）", () => {
  const sessions = [session("sess-parent", [entry({ cost: 1.0 })])];
  const result = reconcile(sessions, 1.5);
  assert.equal(result.delta, -0.5);
  assert.equal(result.withinTolerance, false);
  assert.equal(result.status, "mismatch");
  assert.ok(result.tolerance < Math.abs(result.delta));

  const text = formatReconcileResult(result);
  assert.match(text, /不一致/);
  assert.match(text, /Pi footer/);
});

test("对账文案展示总额、普通调用、压缩三行（压缩单列）", () => {
  const sessions = [
    session("sess-parent", [
      entry({ messageId: "msg-1", kind: "usage", cost: 0.25 }),
      entry({ messageId: "compact:abc", kind: "compaction", cost: 0.5 }),
    ]),
  ];
  const text = formatReconcileResult(reconcile(sessions, 0.75));
  assert.match(text, /插件合计：\$0\.75/);
  assert.match(text, /普通调用 \$0\.25 \+ 压缩 \$0\.50/);
  assert.match(text, /Pi footer：\$0\.75/);
  assert.match(text, /一致/);
});

test("T-026 /reconcile 小额金额不再被舍成 $0.00（差额按原始数值判定与展示）", () => {
  const dir = mkdtempSync(join(tmpdir(), "spendscope-reconcile-"));
  try {
    const text = runReconcileCommand({
      cwd: dir,
      env: {
        PI_SPENDSCOPE_SESSIONS_DIR: dir,
        PI_SPENDSCOPE_FOOTER_TOTAL: "0.0042",
      },
      ui: {},
    });

    // 小额 footer 值不再显示成 $0.00（真机 P0：两边都变 0.00 → 假一致）
    assert.ok(text.includes("Pi footer 值：$0.0042"), text);
    assert.ok(
      !/Pi footer 值：\$\d+\.\d{2}(?!\d)/.test(text),
      `footer 值不应被显示成 $0.00：${text}`,
    );
    // 差额用原始数值展示（插件侧 0，footer 侧 0.0042 → −0.0042）
    assert.ok(text.includes("差额：-$0.0042"), text);
    // 一致 / 不一致按原始数值与容差比较（|−0.0042| < 0.01），不拿舍入后的字符串比较
    assert.ok(text.includes("一致（容差 $0.01 内）"), text);
    assert.equal(RECONCILE_TOLERANCE_USD, 0.01);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("计数信息：保留条目数与被剔除条目数", () => {
  const sessions = [
    session("sess-parent", [entry({ messageId: "msg-1", cost: 0.3 })], {
      childSessionIds: ["sess-child"],
    }),
    session("sess-child", [entry({ sessionId: "sess-child", messageId: "msg-child", cost: 0.3 })]),
  ];
  const result = reconcile(sessions, 0.3);
  assert.equal(result.countedEntries, 1);
  assert.equal(result.droppedEntries, 1);
});
