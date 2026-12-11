/**
 * pi-spendscope —— Pi 原生扩展入口。
 *
 * 约定来源：
 * - 目录结构与职责划分：docs/04-设计方案.md §6
 * - 扩展入口签名（默认导出工厂函数，接收 ExtensionAPI）：Pi 1.8.0 文档 extensions.md
 * - 采集钩子语义：docs/02-Pi-扩展能力与数据落盘.md §3（message_end / session_compact）
 * - 命令与状态栏落点：docs/04-设计方案.md §4、docs/02 §4（registerCommand / ctx.ui.setStatus）
 *
 * 本文件只做「薄绑定」：注册钩子与命令 → 调用 lib/ 与 commands/ 里的逻辑；
 * 所有业务规则（去重、聚合、金额口径、文案格式）都在 lib/ledger.ts、lib/ledger-store.ts
 * 与 lib/spend.ts 中。类型只用 `import type` 引入宿主包，未安装时也会被 Node 的原生
 * 类型剥离擦除，不产生运行时依赖。
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  MessageEndEvent,
  SessionCompactEvent,
  BeforeProviderRequestEvent,
} from "@earendil-works/pi-coding-agent";

import {
  BUDGET_COMMAND_DESCRIPTION,
  BUDGET_COMMAND_NAME,
  runBudgetCommand,
} from "./commands/budget.ts";
import {
  CAPTURE_COMMAND_DESCRIPTION,
  CAPTURE_COMMAND_NAME,
  RecentPayloadBuffer,
  getSharedCaptureState,
  runCaptureCommand,
} from "./commands/capture.ts";
import {
  EXPORT_COMMAND_DESCRIPTION,
  EXPORT_COMMAND_NAME,
  runExportCommand,
} from "./commands/export.ts";
import {
  RECONCILE_COMMAND_DESCRIPTION,
  RECONCILE_COMMAND_NAME,
  runReconcileCommand,
} from "./commands/reconcile.ts";
import {
  SPEND_COMMAND_DESCRIPTION,
  SPEND_COMMAND_NAME,
  runSpendCommand,
} from "./commands/spend.ts";
import {
  VERIFY_COMMAND_DESCRIPTION,
  VERIFY_COMMAND_NAME,
  runVerifyCommand,
} from "./commands/verify.ts";
import {
  WASTE_COMMAND_DESCRIPTION,
  WASTE_COMMAND_NAME,
  WASTE_WIDGET_KEY,
  runWasteCommand,
} from "./commands/waste.ts";
import {
  buildCaptureEvent,
  buildCompactionEvent,
  buildUsageEvent,
  type LooseCompactionEntry,
  type LooseMessage,
} from "./lib/collector.ts";
import { CallSiteTrackerV2 } from "./lib/callsite-v2.ts";
import type { SpendEvent } from "./lib/ledger.ts";
import { appendSpendEvent, readSpendEvents, resolveLedgerFile } from "./lib/ledger-store.ts";
import { resolveCaptureMode } from "./lib/prefix.ts";
import { buildSpendReport, COST_BASIS_LABEL, STATUS_TEXT_PREFIX } from "./lib/spend.ts";
import { formatUsdAdaptive } from "./lib/money.ts";

/** 插件名，与 package.json 的 name 保持一致。 */
export const PLUGIN_NAME = "pi-spendscope";

/** 插件版本，与 package.json 的 version 保持一致。 */
export const PLUGIN_VERSION = "0.1.0";

/** 状态栏条目的 key（稳定 id，避免与其他扩展冲突）。 */
export const SPEND_STATUS_KEY = "pi-spendscope";

/** 落盘失败最多提示一次，避免刷屏。 */
let failureNotified = false;

/** 捕获请求序号：同毫秒内的重复请求也能拿到不同的 messageId。 */
let captureSeq = 0;

/**
 * call site 追踪器（内存态）：算归组键 + 同 call site 相邻两请求的公共前缀 / 分叉偏移。
 *
 * 只保留每个 call site 最近一次请求的字节串（含明文，仅内存比较，不落盘）。
 */
const captureTracker = new CallSiteTrackerV2();

/**
 * 最近两次请求 payload 的内存缓冲（**只在内存**，不落盘、不进账本）。
 *
 * 用途：给 `/capture` 提供「前一次 / 当前一次」请求体，好让回执能显示分叉偏移与
 * 易变原因。hash 模式下命令层只渲染偏移与原因，绝不回显原文；off 模式直接丢弃。
 */
const payloadBuffer = new RecentPayloadBuffer();

/** 当前会话 id（用于去重键的第一段）。 */
function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return "unknown";
  }
}

/** 当前账本文件路径：<cwd>/.pi/spendscope/ledger.jsonl（可用 PI_SPENDSCOPE_DIR 覆盖）。 */
function ledgerFileOf(ctx: ExtensionContext): string {
  return resolveLedgerFile({ cwd: ctx.cwd, env: process.env });
}

/** 宿主 UI 的宽松视图：setStatus / notify 在不同模式下可能缺失。 */
interface LooseUi {
  setStatus?: (key: string, text: string | undefined) => void;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

/** 写盘；失败只提示一次，不影响主流程（账本写入不应阻断会话）。 */
function record(ctx: ExtensionContext, event: SpendEvent | null): void {
  if (!event) return;
  try {
    appendSpendEvent(ledgerFileOf(ctx), event);
  } catch (error) {
    if (!failureNotified) {
      failureNotified = true;
      const detail = error instanceof Error ? error.message : String(error);
      try {
        (ctx.ui as unknown as LooseUi | undefined)?.notify?.(
          `pi-spendscope: 账本写入失败（${detail}）`,
        );
      } catch {
        // UI 不可用时静默忽略。
      }
    }
  }
}

/**
 * 刷新状态栏：显示今日花费（目录估算口径）。
 *
 * 读账本或写状态失败都只影响状态栏本身，不影响会话主流程。
 */
function refreshStatus(ctx: ExtensionContext): void {
  try {
    const events = readSpendEvents(ledgerFileOf(ctx));
    const report = buildSpendReport(events, { today: new Date(), sessionId: sessionIdOf(ctx) });
    (ctx.ui as unknown as LooseUi | undefined)?.setStatus?.(
      SPEND_STATUS_KEY,
      `${STATUS_TEXT_PREFIX}${formatUsdAdaptive(report.todayTotal)} · ${COST_BASIS_LABEL}`,
    );
  } catch {
    // 状态栏是尽力而为的辅助信息。
  }
}

/**
 * Pi 加载扩展时调用的工厂函数。
 *
 * 注册：
 * - `before_provider_request`：请求发出前捕获请求体 → 前缀指纹（默认 hash 模式，不留明文）
 * - `message_end`：每条带 usage 的消息 → 一条 usage 事件
 * - `session_compact`：压缩完成后 → 一条 compaction 事件（金额单列，不混入普通调用总额）
 * - `/spend`：今日 / 本会话花费（目录估算口径）
 * - `/waste`：浪费归因清单 + Top3 浪费点 widget（`ctx.ui.setWidget`）
 * - `/budget`：今日 / 本月预算进度（默认只提醒，不阻断）
 * - `/capture`：捕获模式切换（off / hash / full）
 * - `/reconcile`：与 Pi footer 对账
 *
 * 【id 唯一】状态栏 key、widget key 与命令名共用一个命名空间（每次加载一份），
 * 冲突的命令**不注册**并在控制台报错，避免与其它扩展互相覆盖。
 */
export default function piSpendscope(pi: ExtensionAPI): void {
  // 捕获钩子：只观察，不改请求体。
  // 注意：宿主要求 handler 返回 undefined，否则返回值会替换掉 provider 请求 payload。
  pi.on("before_provider_request", (event: BeforeProviderRequestEvent, ctx: ExtensionContext) => {
    try {
      const mode = resolveCaptureMode(process.env);
      if (mode === "off") return;
      const payload = event?.payload;
      // 留存最近两次请求体（仅内存）：`/capture` 用它算分叉偏移。
      payloadBuffer.push(payload);
      // messageId 只需唯一：时间戳 + 进程内序号（同一毫秒内的重复请求也不撞键）。
      const messageId = `cap:${Date.now().toString(36)}:${captureSeq++}`;
      // 归组 + 分叉：hash 模式下只把偏移量与易变分类结果写进账本，不写原文。
      const sessionId = sessionIdOf(ctx);
      const tracked = captureTracker.observe({ payload, sessionId });
      record(
        ctx,
        buildCaptureEvent({
          payload,
          mode,
          sessionId,
          messageId,
          callSite: tracked.callSite,
          prefixBytes: tracked.prefixBytes,
          divergenceOffset: tracked.divergenceOffset,
          divergenceReason: tracked.divergenceReason,
        }),
      );
    } catch {
      // 捕获失败不得影响请求本身。
    }
  });

  pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) => {
    const message = event?.message as unknown as LooseMessage;
    record(ctx, buildUsageEvent(message, sessionIdOf(ctx)));
    refreshStatus(ctx);
  });

  pi.on("session_compact", (event: SessionCompactEvent, ctx: ExtensionContext) => {
    const entry = event?.compactionEntry as unknown as LooseCompactionEntry;
    // Pi 的 CompactionEntry 没有 provider / model 字段 → 用当前会话模型（ctx.model）补齐；
    // 取不到时事件记为 "unknown" + modelUnknown=true（报告显示「模型未知」），金额口径不变。
    const active = ctx.model;
    record(
      ctx,
      buildCompactionEvent(entry, sessionIdOf(ctx), {
        provider: active?.provider,
        model: active?.id,
      }),
    );
    refreshStatus(ctx);
  });

  // registerCommand 在宿主里始终存在；这里用可选调用以便在没有宿主的测试桩里安全跳过。
  //
  // id 唯一性：状态栏 key（pi-spendscope）、widget key（pi-spendscope-waste）与命令名
  // 共用一个命名空间；重复的命令名一律不注册（并报一次错），避免互相覆盖。
  const usedIds = new Set<string>([SPEND_STATUS_KEY, WASTE_WIDGET_KEY]);
  const reportedConflicts = new Set<string>();

  const registerUniqueCommand = (
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    },
  ): void => {
    if (usedIds.has(name)) {
      if (!reportedConflicts.has(name)) {
        reportedConflicts.add(name);
        console.error(`pi-spendscope: 命令 id 冲突，已跳过注册：${name}`);
      }
      return;
    }
    usedIds.add(name);
    pi.registerCommand?.(name, options);
  };

  registerUniqueCommand(SPEND_COMMAND_NAME, {
    description: SPEND_COMMAND_DESCRIPTION,
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      runSpendCommand(ctx);
      refreshStatus(ctx);
    },
  });

  registerUniqueCommand(WASTE_COMMAND_NAME, {
    description: WASTE_COMMAND_DESCRIPTION,
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      runWasteCommand(ctx);
    },
  });

  registerUniqueCommand(BUDGET_COMMAND_NAME, {
    description: BUDGET_COMMAND_DESCRIPTION,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      runBudgetCommand({ cwd: ctx.cwd, env: process.env, args, ui: ctx.ui });
    },
  });

  registerUniqueCommand(CAPTURE_COMMAND_NAME, {
    description: CAPTURE_COMMAND_DESCRIPTION,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      runCaptureCommand({
        args,
        env: process.env,
        state: getSharedCaptureState(process.env),
        // 惰性注入「最近两次 payload」：回执那一刻才求值，避免固化过期快照。
        payloadSource: () => payloadBuffer.recent(),
        ui: ctx.ui,
      });
    },
  });

  registerUniqueCommand(RECONCILE_COMMAND_NAME, {
    description: RECONCILE_COMMAND_DESCRIPTION,
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      runReconcileCommand({ cwd: ctx.cwd, env: process.env, ui: ctx.ui });
    },
  });

  registerUniqueCommand(EXPORT_COMMAND_NAME, {
    description: EXPORT_COMMAND_DESCRIPTION,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      runExportCommand({
        cwd: ctx.cwd,
        env: process.env,
        args,
        sessionManager: ctx.sessionManager,
        ui: ctx.ui,
      });
    },
  });

  registerUniqueCommand(VERIFY_COMMAND_NAME, {
    description: VERIFY_COMMAND_DESCRIPTION,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      runVerifyCommand({
        cwd: ctx.cwd,
        env: process.env,
        args,
        sessionManager: ctx.sessionManager,
        ui: ctx.ui,
      });
    },
  });
}
