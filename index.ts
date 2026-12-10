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
  SPEND_COMMAND_DESCRIPTION,
  SPEND_COMMAND_NAME,
  runSpendCommand,
} from "./commands/spend.ts";
import {
  buildCaptureEvent,
  buildCompactionEvent,
  buildUsageEvent,
  type LooseCompactionEntry,
  type LooseMessage,
} from "./lib/collector.ts";
import { CallSiteTracker } from "./lib/callsite.ts";
import type { SpendEvent } from "./lib/ledger.ts";
import { appendSpendEvent, readSpendEvents, resolveLedgerFile } from "./lib/ledger-store.ts";
import { resolveCaptureMode } from "./lib/prefix.ts";
import { buildSpendReport, formatStatusText } from "./lib/spend.ts";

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
const captureTracker = new CallSiteTracker();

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
      formatStatusText(report),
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
 * - `/spend` 命令：输出今日 / 本会话花费（目录估算口径）
 */
export default function piSpendscope(pi: ExtensionAPI): void {
  // 捕获钩子：只观察，不改请求体。
  // 注意：宿主要求 handler 返回 undefined，否则返回值会替换掉 provider 请求 payload。
  pi.on("before_provider_request", (event: BeforeProviderRequestEvent, ctx: ExtensionContext) => {
    try {
      const mode = resolveCaptureMode(process.env);
      if (mode === "off") return;
      const payload = event?.payload;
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
    record(ctx, buildCompactionEvent(entry, sessionIdOf(ctx)));
    refreshStatus(ctx);
  });

  // registerCommand 在宿主里始终存在；这里用可选调用以便在没有宿主的测试桩里安全跳过。
  pi.registerCommand?.(SPEND_COMMAND_NAME, {
    description: SPEND_COMMAND_DESCRIPTION,
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      runSpendCommand(ctx);
      refreshStatus(ctx);
    },
  });
}
