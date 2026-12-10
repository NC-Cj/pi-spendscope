/**
 * pi-spendscope —— Pi 原生扩展入口。
 *
 * 约定来源：
 * - 目录结构与职责划分：docs/04-设计方案.md §6
 * - 扩展入口签名（默认导出工厂函数，接收 ExtensionAPI）：Pi 1.8.0 文档 extensions.md
 * - 采集钩子语义：docs/02-Pi-扩展能力与数据落盘.md §3（message_end / session_compact）
 *
 * 本文件只做「薄绑定」：注册钩子 → 调用 lib/ 里的映射与落盘逻辑；
 * 所有业务规则（去重、聚合、金额口径）都在 lib/ledger.ts 与 lib/ledger-store.ts 中。
 * 类型只用 `import type` 引入宿主包，未安装时也会被 Node 的原生类型剥离擦除，不产生运行时依赖。
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";

import {
  buildCompactionEvent,
  buildUsageEvent,
  type LooseCompactionEntry,
  type LooseMessage,
} from "./lib/collector.ts";
import type { SpendEvent } from "./lib/ledger.ts";
import { appendSpendEvent, resolveLedgerFile } from "./lib/ledger-store.ts";

/** 插件名，与 package.json 的 name 保持一致。 */
export const PLUGIN_NAME = "pi-spendscope";

/** 插件版本，与 package.json 的 version 保持一致。 */
export const PLUGIN_VERSION = "0.1.0";

/** 落盘失败最多提示一次，避免刷屏。 */
let failureNotified = false;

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
        ctx.ui?.notify?.(`pi-spendscope: 账本写入失败（${detail}）`);
      } catch {
        // UI 不可用时静默忽略。
      }
    }
  }
}

/**
 * Pi 加载扩展时调用的工厂函数。
 *
 * 注册两个采集钩子：
 * - `message_end`：每条带 usage 的消息 → 一条 usage 事件
 * - `session_compact`：压缩完成后 → 一条 compaction 事件（金额单列，不混入普通调用总额）
 */
export default function piSpendscope(pi: ExtensionAPI): void {
  pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) => {
    const message = event?.message as unknown as LooseMessage;
    record(ctx, buildUsageEvent(message, sessionIdOf(ctx)));
  });

  pi.on("session_compact", (event: SessionCompactEvent, ctx: ExtensionContext) => {
    const entry = event?.compactionEntry as unknown as LooseCompactionEntry;
    record(ctx, buildCompactionEvent(entry, sessionIdOf(ctx)));
  });
}
