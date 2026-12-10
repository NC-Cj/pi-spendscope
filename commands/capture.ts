/**
 * `/capture` 命令 —— 捕获模式切换（off / hash / full）+ 分叉上下文展示（薄壳）。
 *
 * 约定来源：
 * - 命令规划与安全口径：docs/04-设计方案.md §4（`/capture off|hash|full`）、§7「安全与隐私」
 *   （`full` 模式必须在 UI 明示「将保留请求体片段」）
 * - 捕获模式语义 / 明文隔离 / 分叉定位：lib/prefix.ts（只读，纯函数）
 * - 里程碑验收 M2 第 4 条：docs/05-里程碑与验收.md（hash 模式账本不含明文，full 模式有明示提示）
 *
 * 【明文隔离口径】
 * - 默认模式是 `hash`：只存指纹（请求体哈希 + 归一化骨架片段），**不存任何明文**；
 * - `full` 才允许显示归一化后的内容片段，且必须标注 `containsPlaintext=true`；
 * - `off` 完全不捕获。
 *
 * 本文件只做 IO 与 Pi 交互（读写环境变量持久化 + notify 输出）；
 * 模式解析 / 文案 / 分叉上下文渲染都在纯函数里，便于直接单测。
 */
import {
  CAPTURE_MODES,
  CAPTURE_MODE_ENV,
  DEFAULT_CAPTURE_MODE,
  allowsSnippet,
  analyzePrefix,
  contentSnippet,
  resolveCaptureMode,
  serializePayloadBytes,
  type CaptureMode,
} from "../lib/prefix.ts";

/** 命令名（Pi 侧以 `/capture` 调用）。 */
export const CAPTURE_COMMAND_NAME = "capture";

/** 命令描述（出现在斜杠命令补全里）。 */
export const CAPTURE_COMMAND_DESCRIPTION =
  "切换捕获模式（off / hash / full，默认 hash 只存指纹）并展示分叉上下文";

/**
 * 全部合法捕获模式（本地别名，值来源 lib/prefix.ts 的 `CAPTURE_MODES`，不重复定义）。
 *
 * 用 `string[]` 形态，方便直接拼进错误提示文案。
 */
export const CAPTURE_MODE_VALUES: readonly string[] = CAPTURE_MODES;

/** 捕获模式状态（内存态；持久化走环境变量 `PI_SPENDSCOPE_CAPTURE`）。 */
export interface CaptureState {
  /** 当前捕获模式。 */
  mode: CaptureMode;
}

/** 状态创建参数。 */
export interface CaptureStateOptions {
  /** 环境变量来源（默认 process.env）：读取已持久化的模式。 */
  env?: Record<string, string | undefined>;
}

/**
 * 创建捕获状态。
 *
 * 默认是 `hash`（只存指纹，不留明文）；
 * 若环境变量 `PI_SPENDSCOPE_CAPTURE` 里有合法值则沿用它（非法值一律回落 hash）。
 */
export function createCaptureState(options: CaptureStateOptions = {}): CaptureState {
  const env = options.env ?? process.env;
  return { mode: resolveCaptureMode(env) };
}

/** 取当前捕获模式。 */
export function getCaptureMode(state: CaptureState): CaptureMode {
  return state.mode;
}

/** 模式写入参数。 */
export interface SetCaptureModeOptions {
  /**
   * 持久化目标（写 `PI_SPENDSCOPE_CAPTURE`）。
   * 传 `null` 表示只改内存态；缺省写 `process.env`。
   */
  persist?: Record<string, string | undefined> | null;
}

/**
 * 设置捕获模式（改内存态 + 可选持久化到环境变量）。
 *
 * 持久化失败（只读环境、宿主冻结对象等）不抛错，只是不落盘。
 */
export function setCaptureMode(
  state: CaptureState,
  mode: CaptureMode,
  options: SetCaptureModeOptions = {},
): CaptureMode {
  state.mode = mode;
  const target = options.persist === undefined ? process.env : options.persist;
  if (!target) return state.mode;
  try {
    target[CAPTURE_MODE_ENV] = mode;
  } catch {
    // 持久化失败不报错：内存态已经生效，只是下次启动不保留。
  }
  return state.mode;
}

/**
 * 解析捕获模式参数（`off` / `hash` / `full`，大小写与首尾空白不敏感）。
 *
 * 非法输入返回 `undefined`（调用方负责给友好提示）。
 */
export function parseCaptureMode(input: string): CaptureMode | undefined {
  if (typeof input !== "string") return undefined;
  const normalized = input.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return (CAPTURE_MODES as readonly string[]).includes(normalized)
    ? (normalized as CaptureMode)
    : undefined;
}

/** 各模式的说明文案（回执的正文部分）。 */
const MODE_TEXT: Record<CaptureMode, string> = {
  off: "off：不捕获（不写指纹，也不写片段）。",
  hash: "hash：只存指纹（请求体哈希 + 归一化骨架片段，不含明文）。",
  full: "full：将保留请求体片段（仅本地文件，含明文；containsPlaintext=true）。",
};

/**
 * 渲染捕获模式说明文案。
 *
 * - `hash` 明示「只存指纹」；
 * - `full` 明示「将保留请求体片段」（docs/04 §7 的硬要求）。
 */
export function renderCaptureModeText(mode: CaptureMode): string {
  return MODE_TEXT[mode] ?? MODE_TEXT[DEFAULT_CAPTURE_MODE];
}

/** 渲染非法模式参数的友好提示（列出可用模式，不抛错）。 */
export function renderInvalidCaptureModeText(input: string): string {
  const shown = typeof input === "string" && input.trim().length > 0 ? input.trim() : "（空）";
  return (
    `pi-spendscope：未知捕获模式「${shown}」。` +
    `可用模式：${CAPTURE_MODE_VALUES.join(" / ")}。` +
    `off（不捕获）、hash（只存指纹，默认）、full（将保留请求体片段）。`
  );
}

/** 分叉上下文渲染参数。 */
export interface DivergenceContextOptions {
  /** 当前捕获模式（决定是否允许显示片段）；缺省 `hash`（不显示任何明文）。 */
  mode?: CaptureMode;
  /** full 模式下片段的最大字节数。 */
  maxBytes?: number;
}

/**
 * 渲染分叉上下文：分叉偏移 + 易变原因（+ full 模式下的归一化内容片段）。
 *
 * 明文隔离：
 * - `hash`（默认）/ `off` 只输出偏移与易变原因，**不含任何请求体原文**；
 * - `full` 才显示归一化后的内容片段，并标注 `containsPlaintext=true`。
 */
export function renderDivergenceContext(
  prev: unknown,
  curr: unknown,
  options: DivergenceContextOptions = {},
): string {
  const mode = options.mode ?? DEFAULT_CAPTURE_MODE;
  const analysis = analyzePrefix(serializePayloadBytes(prev), serializePayloadBytes(curr));
  const lines: string[] = [];

  if (analysis.identical) {
    lines.push("分叉上下文：两次请求完全一致（公共前缀 = 全长），无分叉。");
  } else {
    lines.push(
      `分叉上下文：分叉偏移 ${analysis.offset} 字节（公共前缀 ${analysis.prefixBytes} 字节）。`,
    );
    lines.push(
      analysis.volatile
        ? `易变内容：是（${analysis.reason ?? "unknown"}）`
        : "易变内容：否（内容性差异，不是易变字段）",
    );
  }

  if (allowsSnippet(mode)) {
    const content = contentSnippet(curr, options.maxBytes);
    const tail = content.truncated ? "…" : "";
    lines.push(
      `请求体片段（归一化内容，containsPlaintext=true，${content.bytes} 字节）：${content.snippet}${tail}`,
    );
  } else if (mode === "off") {
    lines.push("请求体片段：off 模式不捕获，不显示。");
  } else {
    lines.push("请求体片段：hash 模式不显示（只输出偏移与易变原因）。");
  }

  return lines.join("\n");
}

/** 命令核心逻辑的输入（全部可注入，便于单测）。 */
export interface CaptureCommandInput {
  /** 斜杠命令参数（原始串，如 `full`；空串表示「查看当前模式」）。 */
  args?: string;
  /** 状态（缺省由调用方提供，见 `createCaptureState`）。 */
  state: CaptureState;
  /** 持久化目标（写 `PI_SPENDSCOPE_CAPTURE`）；`null` 表示不持久化。 */
  persist?: Record<string, string | undefined> | null;
  /** 上一请求 payload（用于分叉上下文展示；缺省则不展示）。 */
  prevPayload?: unknown;
  /** 当前请求 payload（用于分叉上下文展示；缺省则不展示）。 */
  currPayload?: unknown;
}

/** 命令核心逻辑的结果。 */
export interface CaptureCommandResult {
  /** 结束时的捕获模式（非法参数时保持原模式）。 */
  mode: CaptureMode;
  /** 是否成功（非法参数 → false）。 */
  ok: boolean;
  /** 回执文案（成功 / 失败都给出可读文案）。 */
  text: string;
}

/**
 * `/capture` 的纯逻辑：解析参数 → 切换模式 → 产出回执文案。
 *
 * 不做 IO（持久化由调用方决定，见 `persist`），不抛错（非法参数只给友好提示）。
 */
export function resolveCaptureCommand(input: CaptureCommandInput): CaptureCommandResult {
  const { state } = input;
  const raw = typeof input.args === "string" ? input.args.trim() : "";

  // 不带参数：保持当前模式（默认 hash），只回报当前状态。
  if (raw.length === 0) {
    const mode = getCaptureMode(state);
    const text =
      `pi-spendscope：捕获模式未变更，当前为 ${mode}。${renderCaptureModeText(mode)}` +
      `可用模式：${CAPTURE_MODE_VALUES.join(" / ")}。`;
    return { mode, ok: true, text };
  }

  const parsed = parseCaptureMode(raw);
  if (parsed === undefined) {
    return { mode: getCaptureMode(state), ok: false, text: renderInvalidCaptureModeText(raw) };
  }

  setCaptureMode(state, parsed, { persist: input.persist ?? null });
  const text = withDivergence(
    `pi-spendscope：捕获模式已切换为 ${parsed}。${renderCaptureModeText(parsed)}`,
    input,
    parsed,
  );
  return { mode: parsed, ok: true, text };
}

/** 有分叉上下文时追加一段。 */
function withDivergence(text: string, input: CaptureCommandInput, mode: CaptureMode): string {
  if (input.prevPayload === undefined && input.currPayload === undefined) return text;
  return `${text}\n${renderDivergenceContext(input.prevPayload, input.currPayload, { mode })}`;
}

/** 命令运行所需的最小上下文（宿主真实类型更宽，这里只声明用到的部分）。 */
export interface CaptureCommandContext {
  /** 斜杠命令参数（如 `full`）。 */
  args?: string;
  /** 环境变量来源（默认 process.env）；模式持久化也写这里。 */
  env?: Record<string, string | undefined>;
  /** 复用已有状态（缺省用进程内共享状态）。 */
  state?: CaptureState;
  /** 上一请求 payload（可选，用于分叉上下文展示）。 */
  prevPayload?: unknown;
  /** 当前请求 payload（可选，用于分叉上下文展示）。 */
  currPayload?: unknown;
  ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}

/** 进程内共享状态：同一会话里多次 `/capture` 复用。 */
let sharedState: CaptureState | undefined;

/** 取进程内共享的捕获状态（首次调用时按环境变量初始化）。 */
export function getSharedCaptureState(env: Record<string, string | undefined> = process.env): CaptureState {
  if (sharedState === undefined) sharedState = createCaptureState({ env });
  return sharedState;
}

/** 重置进程内共享状态（测试用）。 */
export function resetSharedCaptureState(): void {
  sharedState = undefined;
}

/**
 * 执行 `/capture`：切换捕获模式 → 持久化到环境变量 → 通过 `ctx.ui.notify` 回执。
 *
 * 非法参数只给友好提示，不抛错、不改模式。
 */
export function runCaptureCommand(ctx: CaptureCommandContext): string {
  const env = ctx.env ?? process.env;
  const state = ctx.state ?? getSharedCaptureState(env);
  const result = resolveCaptureCommand({
    args: ctx.args,
    state,
    persist: env,
    prevPayload: ctx.prevPayload,
    currPayload: ctx.currPayload,
  });

  try {
    ctx.ui?.notify?.(result.text, result.ok ? "info" : "warning");
  } catch {
    // UI 不可用时静默忽略（返回值仍带完整文案）。
  }
  return result.text;
}
