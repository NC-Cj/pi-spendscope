# commands/ —— 斜杠命令

每个斜杠命令一个文件，由 `index.ts` 统一注册到 Pi（`pi.registerCommand(name, { description, handler })`）。
下表列出**当前实际存在**的全部命令模块（`ls commands` 一一对应，共 7 个）：

| 模块 | 命令名 | 用途 | 注册方式 | 对应任务 |
|---|---|---|---|---|
| `spend.ts` | `/spend` | 今日 / 本会话花费（压缩成本单列），目录估算口径。 | `index.ts` 用 `pi.registerCommand(SPEND_COMMAND_NAME, …)` 注册；handler 调 `runSpendCommand(ctx)` 并刷新状态栏。 | T-003 |
| `waste.ts` | `/waste` | 浪费归因 findings 清单（含证据）+ Top3 浪费点 widget + 定点提醒（同一 call site 只提醒一次）。 | `index.ts` 用 `pi.registerCommand(WASTE_COMMAND_NAME, …)` 注册；handler 调 `runWasteCommand(ctx)`，widget 由 `ctx.ui.setWidget(WASTE_WIDGET_KEY, string[])` 写入。 | T-014 |
| `budget.ts` | `/budget` | 今日 / 本月预算进度（额度来自 `PI_SPENDSCOPE_BUDGET_DAILY` / `PI_SPENDSCOPE_BUDGET_MONTHLY`）；达 80% 提醒一次，**默认只提醒不阻断**。 | `index.ts` 用 `pi.registerCommand(BUDGET_COMMAND_NAME, …)` 注册；handler 调 `runBudgetCommand({ cwd, env, args, ui })`。 | T-011 / T-019 |
| `capture.ts` | `/capture` | 捕获模式切换（`off` / `hash` / `full`，默认 `hash` 只存指纹）+ 分叉上下文展示（偏移 / 易变原因；`full` 才显示片段）。 | `index.ts` 用 `pi.registerCommand(CAPTURE_COMMAND_NAME, …)` 注册；handler 调 `runCaptureCommand({ args, env, state, payloadSource, ui })`，`payloadSource` 由 `index.ts` 的内存缓冲（`RecentPayloadBuffer`）惰性提供最近两次 payload。 | T-017 / T-020 |
| `reconcile.ts` | `/reconcile` | 与 Pi footer 对账：插件总额 / footer 值 / 差额（口径 = usage + compaction，目录估算）。 | `index.ts` 用 `pi.registerCommand(RECONCILE_COMMAND_NAME, …)` 注册；handler 调 `runReconcileCommand({ cwd, env, ui })`。 | T-018 / T-019 |
| `export.ts` | `/export` | 导出 md / csv / html 三份文件并回显路径；内容脱敏、HTML 转义。 | `index.ts` 用 `pi.registerCommand(EXPORT_COMMAND_NAME, …)` 注册；handler 调 `runExportCommand({ cwd, env, args, sessionManager, ui })`。 | T-021 / T-024 |
| `verify.ts` | `/verify` | L1 确定性比对输出（逐项结果 / 差异类型 / 差异字段名）；纯本地只读，外呼 0 次。 | `index.ts` 用 `pi.registerCommand(VERIFY_COMMAND_NAME, …)` 注册；handler 调 `runVerifyCommand({ cwd, env, args, sessionManager, ui })`。 | T-023 / T-024 |

约定：

- 每个命令文件导出一个 `*_COMMAND_NAME` / `*_COMMAND_DESCRIPTION` 常量与一个 `runXxxCommand(ctx)` 入口；
  `index.ts` 只做**薄绑定**（取 ctx → 调 `runXxxCommand` → 文案交给 `ctx.ui.notify`），业务逻辑留在 lib/ 与 commands/ 里。
- 命令名、状态栏 key（`pi-spendscope`）、widget key（`pi-spendscope-waste`）三者不得重复：
  `index.ts` 每次加载维护一份 id 命名空间，冲突的命令不注册并报错。
- 默认只读本地数据，不自动切模型、不自动改缓存参数、不阻断请求（`/budget` 的 `enforce` 默认关，且需二次确认才开启）。

计划中但**尚未实现**的命令（无对应模块文件，勿在文档里当作可用）：`/price`、`/ledger`。
