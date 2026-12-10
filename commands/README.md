# commands/ —— 斜杠命令

按 `docs/04-设计方案.md` §4 的规划，每个命令一个文件，由 `index.ts` 注册到 Pi：

| 计划命令 | 作用 | 对应任务 |
|---|---|---|
| `/spend` | 今日/本周/本月支出，与 Pi footer 对账 | T-003（已落地：今日 + 本会话 + 压缩单列） |
| `/waste` | 浪费归因清单（含 `--explain <id>`） | T-007 |
| `/budget` | 预算设置与当前进度（`daily` / `monthly` / `enforce`） | T-011 |
| `/price` | 查看或覆盖模型单价（标注来源） | T-008 |
| `/verify <id>` | 回放验证 + 盲评 A/B | T-013 |
| `/ledger` | 决策与已实现节省（projected vs realized） | T-013 |

约定：

- 每个命令文件导出一个注册函数，由入口统一调用 `pi.registerCommand(name, {...})`。
- 默认只读本地数据，不自动切模型、不自动改缓存参数、不阻断请求。

本任务（T-001）只搭建骨架，故此目录暂时只有本说明文件。

T-003 起，`spend.ts` 已落地：

- 导出 `SPEND_COMMAND_NAME` / `SPEND_COMMAND_DESCRIPTION` / `collectSpendReport` /
  `renderSpendReport` / `runSpendCommand`；由 `index.ts` 用 `pi.registerCommand("spend", …)` 注册。
- 计算全在 `lib/spend.ts`（纯函数）；本文件只读账本文件并通过 `ctx.ui.notify` 输出。
