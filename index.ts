/**
 * pi-spendscope —— Pi 原生扩展入口。
 *
 * 约定来源：
 * - 目录结构与职责划分：docs/04-设计方案.md §6
 * - 扩展入口签名（默认导出工厂函数，接收 ExtensionAPI）：Pi 1.8.0 文档 extensions.md
 *
 * 本文件当前只承担骨架职责：后续里程碑再按需注册 hooks / commands / status / widget。
 * 类型只用 `import type` 引入宿主包，未安装时也会被 Node 的原生类型剥离擦除，不产生运行时依赖。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 插件名，与 package.json 的 name 保持一致。 */
export const PLUGIN_NAME = "pi-spendscope";

/** 插件版本，与 package.json 的 version 保持一致。 */
export const PLUGIN_VERSION = "0.1.0";

/**
 * Pi 加载扩展时调用的工厂函数。
 * 骨架阶段不注册任何钩子或命令；业务能力按 T-002 起的里程碑逐项落地。
 */
export default function piSpendscope(_pi: ExtensionAPI): void {
  // noop：骨架期不注册行为。
}
