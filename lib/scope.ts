/**
 * 对账范围层 —— 按工作目录（cwd）过滤会话（纯函数，无 IO）。
 *
 * 【为什么需要这一层：真机 P0 缺陷】
 * `lib/sessions.ts` 的 `collectReconcileInput(dir)` 会扫描会话目录（默认
 * `~/.pi/agent/sessions`）下的**全部**会话文件，且**不按 cwd 过滤**。
 * 真机实测（独立目录）：插件总额显示 `$10.61`（把整台机器 61 个会话的钱都算进来了），
 * 而该目录真实花费只有 `$0.0042`；只有把 `PI_SPENDSCOPE_SESSIONS_DIR` 指向本目录，
 * 数值才立刻正确。
 *
 * 也就是说：**会话目录 ≠ 项目目录**。同一个 `~/.pi/agent/sessions` 下躺着所有项目的会话，
 * 对账时必须按会话 header 里的 `cwd` 字段（Pi 会话文件首行 `{"type":"session", ...}`）
 * 收敛到当前工作目录，否则「本项目花费」会被其它项目的历史会话污染。
 *
 * 【数据来源】cwd 只认会话文件首行 `type:"session"` 的 `cwd` 字段
 * （由 `lib/sessions.ts` 的 `parseSessionFile` 解析进 `ParsedSession.cwd`）。
 *
 * 【比较口径】
 * - **大小写不敏感**：`D:/Code` 与 `d:/code` 视为同一目录（Windows 常见）。
 * - **路径分隔符归一化**：`D:/x` 与 `D:\x` 视为同一目录（Pi 写的是 `D:\x`）。
 * - **末尾斜杠忽略**：`D:/x/` 与 `D:/x` 视为同一目录。
 *
 * 【老会话没有 cwd 怎么办】
 * 早期版本的会话文件首行没有 `cwd` 字段。默认**保留**这类会话（宁可多算也不要静默丢数据），
 * 需要严格收敛时用 `strictCwd: true` 显式排除。
 *
 * 【本文件是纯函数】只做「字符串归一化 + 数组过滤」，不做 IO、不读文件、不写任何状态，
 * 因此可以直接单测；IO 侧的便捷函数 `collectReconcileInputScoped` 在 `lib/sessions.ts`。
 */

/** 会话对象的最小结构（只关心 header 里的 `cwd`）。 */
export interface ScopedSession {
  /** 会话工作目录（来自会话文件首行 `type:"session"` 的 `cwd` 字段；可能缺失）。 */
  cwd?: string | undefined;
}

/** cwd 过滤选项。 */
export interface CwdScopeOptions {
  /**
   * 严格模式：把**没有 cwd 信息**的会话（老版本会话文件）也排除。
   * 默认 `false`（保留），避免静默丢数据。
   */
  strictCwd?: boolean;
}

/**
 * 归一化 cwd 字符串（比较用）。
 *
 * 步骤：空值 → `""`（表示「无 cwd 信息」）→ 反斜杠转正斜杠 → 压缩重复斜杠 →
 * 去掉末尾斜杠 → 小写。
 *
 * 例：`"D:\\Code\\example-project"`、`"d:/code/example-project/"`、`"D:/Code/example-project"`
 * 全部归一化为 `"d:/code/example-project"`。
 */
export function normalizeCwd(cwd: string | undefined | null): string {
  if (typeof cwd !== "string") return "";
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return "";
  let normalized = trimmed.replace(/\\/g, "/");
  // 保留 UNC 前导 `//`，其余重复斜杠压成一个。
  const unc = normalized.startsWith("//");
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (unc) normalized = `/${normalized}`;
  // `/d:/x` → `d:/x`（Pi 在个别平台会写成带前导斜杠的盘符形式）。
  normalized = normalized.replace(/^\/([a-zA-Z]:)/, "$1");
  // 去掉末尾斜杠（根目录 `/` 保留）。
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized.toLowerCase();
}

/**
 * 两个 cwd 是否指向同一目录（大小写不敏感 + 分隔符归一化 + 忽略末尾斜杠）。
 *
 * 任一侧为空（无 cwd 信息）时返回 `false`。
 */
export function isSameCwd(left: string | undefined | null, right: string | undefined | null): boolean {
  const a = normalizeCwd(left);
  const b = normalizeCwd(right);
  if (a.length === 0 || b.length === 0) return false;
  return a === b;
}

/**
 * 判断某个会话是否属于目标 cwd。
 *
 * 规则：
 * - 目标 cwd 为空（未指定）→ 一律 `true`（等于不过滤，保持旧行为）。
 * - 会话没有 cwd 信息 → 默认 `true`（保留，不静默丢数据）；`strictCwd: true` 时为 `false`。
 * - 否则按归一化后的路径比较。
 */
export function sessionInCwd(
  session: ScopedSession,
  cwd: string | undefined | null,
  options: CwdScopeOptions = {},
): boolean {
  const target = normalizeCwd(cwd);
  if (target.length === 0) return true;
  const own = normalizeCwd(session?.cwd);
  if (own.length === 0) return options.strictCwd !== true;
  return own === target;
}

/**
 * 按 cwd 过滤会话（纯函数；不修改入参，返回新数组）。
 *
 * 只影响「本项目范围」判定，不改会话内容、不改父子关系、不改金额。
 */
export function filterSessionsByCwd<T extends ScopedSession>(
  sessions: readonly T[],
  cwd: string | undefined | null,
  options: CwdScopeOptions = {},
): T[] {
  return sessions.filter((session) => sessionInCwd(session, cwd, options));
}
