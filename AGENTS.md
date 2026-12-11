# AGENTS.md（pi-spendscope 项目级）

## 项目用途
调研并设计一个 **Pi 原生插件**：把 poliora（成本账本/预算）与 inferopt（浪费归因、
可验证节省）的思路适配到 Pi Agent。方案文档在 `docs/`，入口说明在 `README.md`。
插件名：**pi-spendscope**。当前阶段：**功能闭环已完成**（7 个斜杠命令 + 3 个钩子 + 状态栏/widget，
真机验收见 `docs/06-真机验收报告.md`）。

## 开发流程
- 需求 → 拆任务 → 实现 → **实跑验收命令** → 提交 → 归档说明。完成判据是实跑测试，不是自述。
- 同一批可并行的子任务靠**文件所有权**隔离（互不修改同一文件）；worker 不跑 git、不跑全量测试。
- 不改弱测试（删用例 / 加 skip / 放宽断言）。
- 改动触及定价 / 计费 / 凭证 / 数据删除等高风险领域时，先自审再提交。
- 开发模型只用 `minimax-cn/MiniMax-M3.1-Flash`（用户硬约束）。

## 技术约定
- 插件为 Pi 扩展（TypeScript，jiti 免编译），加载于 `~/.pi/agent/extensions/` 或项目 `.pi/extensions/`。
- 目标 Pi 版本 1.8.0；实际运行的可能是全局 `@agegr/pi-web` 内嵌版本，**两条路径都要验证**。
- 数据全本地；**不读 `~/.pi/agent/auth.json`，不写 Pi 会话文件，不联网外传**。
- 价格一律复用 Pi 内置目录（`@earendil-works/pi-ai` provider data / `models-store.json`），
  用户覆盖走独立 `prices.json` 并标注来源。

## 常用命令
- 试用插件：`pi -e ./`（仓库根目录即插件包根目录）
- 安装/卸载：`pi install ./` / `pi list` / `pi remove ./`（注意：`pi install ./` 会写 `~/.pi/agent/settings.json`，需用户显式授权）
- 测试：`node --test test/`（零依赖，Node 24 原生类型剥离；新增 `test/*.test.ts` 无需改入口）
- 类型检查：`npm run typecheck`（离线，用 Node 原生类型剥离加载 `index.ts`；**不得联网强装依赖**）

## 禁止操作
- 不执行指向生产环境的命令；不读写凭证文件；不提交 `.env` / `auth.json`。
- 不修改 Pi 自身发行包目录（`~/.pi/agent/install/`）与 `~/.pi/agent/settings.json`。
- 报告中所有金额必须标注"目录估算"口径（`cost.totalFromProvider=false`）。
- 不自动切换模型、不自动改缓存参数、不阻断请求（除非用户显式 `enforce`）。
