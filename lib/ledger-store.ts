/**
 * 账本落盘层 —— JSONL 追加写入 + 路径解析。
 *
 * 约定来源：
 * - 目录结构与职责划分：docs/04-设计方案.md §6
 * - 存储位置：项目工作目录下 `.pi/spendscope/ledger.jsonl`（可用 PI_SPENDSCOPE_DIR 覆盖）
 *
 * 写入策略：单行 JSONL 追加（一次 write 调用写一整行），避免半写坏文件；
 * 读回时跳过无法解析的坏行。绝不写入 ~/.pi/agent/ 目录，也不写入任何凭证内容。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  aggregate,
  createSpendEvent,
  writeEvent,
  type LedgerSummary,
  type SpendEvent,
  type WriteResult,
} from "./ledger.ts";

/** 默认账本目录（相对项目工作目录）。 */
export const LEDGER_DIR_SEGMENTS = [".pi", "spendscope"] as const;

/** 默认账本文件名。 */
export const LEDGER_FILE_NAME = "ledger.jsonl";

/** 覆盖账本目录的环境变量。 */
export const LEDGER_DIR_ENV = "PI_SPENDSCOPE_DIR";

/** 路径解析参数（全部可注入，便于测试）。 */
export interface LedgerPathOptions {
  /** 项目工作目录，默认 process.cwd()。 */
  cwd?: string;
  /** 环境变量来源，默认 process.env。 */
  env?: Record<string, string | undefined>;
  /** 直接指定账本目录（优先于环境变量）。 */
  dir?: string;
  /** 账本文件名，默认 ledger.jsonl。 */
  fileName?: string;
}

/** 解析账本目录：显式 dir > 环境变量 PI_SPENDSCOPE_DIR > <cwd>/.pi/spendscope。 */
export function resolveLedgerDir(options: LedgerPathOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const override = options.dir ?? env[LEDGER_DIR_ENV];
  if (typeof override === "string" && override.length > 0) {
    return path.resolve(cwd, override);
  }
  return path.resolve(cwd, ...LEDGER_DIR_SEGMENTS);
}

/** 解析账本文件路径。 */
export function resolveLedgerFile(options: LedgerPathOptions = {}): string {
  const fileName = options.fileName ?? LEDGER_FILE_NAME;
  return path.join(resolveLedgerDir(options), fileName);
}

/** 读取账本文件中的事件；坏行跳过（不抛错）。 */
export function readSpendEvents(filePath: string): SpendEvent[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8");
  const events: SpendEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      events.push(createSpendEvent(JSON.parse(trimmed) as never));
    } catch {
      // 跳过无法解析的行（半写坏行或外来写入），不中断读取。
    }
  }
  return events;
}

/**
 * 追加一条事件到账本文件。
 *
 * 追加前先按去重键 (sessionId, messageId) 与文件内已有事件比对：
 * 已存在则返回 duplicate，不重复写盘。
 */
export function appendSpendEvent(filePath: string, event: SpendEvent): WriteResult {
  const existing = readSpendEvents(filePath);
  const result = writeEvent(existing, event);
  if (result.status === "duplicate") {
    return result;
  }
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(result.event)}\n`, "utf-8");
  return result;
}

/** 读取账本并按口径聚合。 */
export function loadLedgerSummary(filePath: string): LedgerSummary {
  return aggregate(readSpendEvents(filePath));
}
