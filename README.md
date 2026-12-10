# pi-spendscope —— Pi Agent 原生「成本记录 + 浪费归因」插件方案

> 状态：方案设计（调研已完成，未开始编码）
> 目标读者：本仓库维护者 / 插件实现者

## 一句话

把 **poliora**（local-first AI 用量与成本管控套件）的账本/预算能力，和 **inferopt**
（从本地日志里找出「钱花在哪、为什么白花」）的归因能力，适配成 **Pi 原生插件**：
既长在 Pi 的编辑器/状态栏/斜杠命令里，也遵守两条底线——**不静默改变模型路由**、
**没有数据支撑就不下结论**。

## 核心结论（调研得到的四条硬事实）

1. **成本数据不需要新建采集通道。** Pi 已在会话 JSONL 里逐条落盘 `usage`
   （input/output/cacheRead/cacheWrite/totalTokens 与 `cost{input,output,cacheRead,cacheWrite,total}`），
   并内置官方定价目录（`@earendil-works/pi-ai` 的 provider JSON：43 provider / 1845 模型，
   USD per 1M tokens）。footer 已经显示 `$cost`，`/session` 已有每模型成本明细。
   → 我们的差异化**不在**"算得更准"，而在**归因与可验证节省**。

2. **Pi 侧无法照搬 inferopt 的"前缀分叉定位"，因为会话 JSONL 不记录发给模型的请求体。**
   → 要做必须在**进程内**用扩展钩子 `before_provider_request` 捕获请求体（Pi 原生，
   比让用户配外部 HTTP 代理更符合 Pi 体验）。这是本方案的技术核心。

3. **Pi 生态的成本插件已经很多且高度同质化**（pi-tokenburn、pi-usage-bar、pi-tracker、
   @mturley/pi-usage-extension、pi-usage-ledger、@po.dev/pi-usage-dashboard 等十余个），
   共同形态是"实时 footer + 简单按模型历史"，**没有一个**做到
   「缓存未命中归因 + 定位到字节偏移 + 节省额分档可验证」。

4. **外部工具已原生支持 Pi**：tokenatlas v1.32.0 直接读 `~/.pi/agent/sessions` 并自带 prices.json
   与 `tokenatlas cache` 归因命令。→ 我们的护城河必须是 **Pi 进程内的实时性 + 前缀级证据 + 可回放验证**，
   而非"能导出 CSV"。

## 方案结构

```
pi-spendscope/                插件名（已定）
├── index.ts                 入口：注册 hooks / commands / status / widget
├── lib/
│   ├── ledger.ts            成本账本（追加写 JSONL + 汇总聚合）
│   ├── pricing.ts           单价解析（Pi 内置目录 → 用户覆盖 → 标注来源）
│   ├── prefix.ts            请求体规范化 + 公共前缀/分叉字节偏移计算
│   ├── attribution.ts       finding 生成（前缀漂移 / 缓存未命中 / 降级候选 / Batch 候选）
│   ├── savings.ts           节省额计算与分档（determined / estimate / potential）
│   ├── budget.ts            日/月预算与提醒节流
│   └── report.ts            Markdown/CSV/HTML 报告导出
├── commands/                /spend /waste /budget /price /ledger /verify
└── docs/                    本方案文档
```

## 五个能力域

| 域 | 来源 | Pi 原生落点 |
|---|---|---|
| A 用量与成本账本 | poliora | `ctx.appendUsage` + `message_end`/`turn_end` 钩子、状态栏 `setStatus` |
| B 浪费归因（核心） | inferopt | `before_provider_request` 捕获请求体 → 前缀指纹/分叉偏移 |
| C 可验证节省 | inferopt | `/verify` 重放真实请求 + 盲评 A/B + 决策账本 |
| D 预算护栏 | poliora | `/budget` 设置阈值、到期提醒（默认只提醒不阻断） |
| E 报告与导出 | poliora | `/spend --format html/csv`（本地文件，不起服务；dashboard 放二期） |

## 差异化定位（一句话版）

> 现有 Pi 插件回答"我花了多少钱"；本插件回答"**哪一次请求、因为什么原因白花了，
> 并且告诉你改成什么样能省下多少、怎么验证**"。

## 文档索引

- [01 调研：poliora 与 inferopt](docs/01-调研-poliora-inferopt.md)
- [02 事实：Pi 扩展能力与数据落盘](docs/02-Pi-扩展能力与数据落盘.md)
- [03 竞品与差异化](docs/03-竞品与差异化.md)
- [04 插件设计方案](docs/04-设计方案.md)
- [05 里程碑与验收标准](docs/05-里程碑与验收.md)

## 下一步

1. 用户确认方案范围（是否包含 Batch 候选、是否做 HTML 报告、是否做 `/verify` 回放）。
2. M1 起手：先做只读的 `/spend` 账本，与 Pi footer 数字逐条对齐（误差 0）再往下做。
