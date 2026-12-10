# AGENTS.md（pi-spendscope 项目级）

## 项目用途
调研并设计一个 **Pi 原生插件**：把 poliora（成本账本/预算）与 inferopt（浪费归因、
可验证节省）的思路适配到 Pi Agent。方案文档在 `docs/`，入口说明在 `README.md`。

## 开发流程（task_loop）
- 每批结束 → 调度员**实跑全量 `node --test test/`** → 逐任务提交与勾选 → 归档 dev-progress。
- M1 对账（与 footer 误差 0、子代理不双算）通过前不开 M2+。
- 开发模型只用 `minimax-cn/MiniMax-M3.1-Flash`（用户硬约束）。

## 技术约定
- 插件为 Pi 扩展（TypeScript，jiti 免编译），加载于 `~/.pi/agent/extensions/` 或项目 `.pi/extensions/`。
- 目标 Pi 版本 1.8.0；实际运行的可能是全局 `@agegr/pi-web` 内嵌版本，**两条路径都要验证**。
- 数据全本地；**不读 `~/.pi/agent/auth.json`，不写 Pi 会话文件，不联网外传**。
- 价格一律复用 Pi 内置目录（`@earendil-works/pi-ai` provider data / `models-store.json`），
  用户覆盖走独立 `prices.json` 并标注来源。

## 常用命令
- 试用插件：`pi -e ./pi-spendscope`
- 安装/卸载：`pi install ./pi-spendscope` / `pi list` / `pi remove pi-spendscope`
- 测试：`node --test test/`（零依赖，Node 24 原生类型剥离；具体命令按任务验收标准给）
- 类型检查：骨架任务（T-001）确定；不得联网强装依赖
- 查任务池状态：`node <profile>/node_modules/dsh-task-suite/bin/dsh-task -C . --status`

## 禁止操作
- 不执行指向生产环境的命令；不读写凭证文件；不提交 `.env` / `auth.json`。
- 不修改 Pi 自身发行包目录（`~/.pi/agent/install/`）与 `~/.pi/agent/settings.json`。
- 报告中所有金额必须标注"目录估算"口径（`cost.totalFromProvider=false`）。
- 不自动切换模型、不自动改缓存参数、不阻断请求（除非用户显式 `enforce`）。
