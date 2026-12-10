# pi-spendscope —— Pi Agent 原生「成本记录 + 浪费归因」插件方案

> 状态：方案设计已定稿，插件骨架已落地（T-001 起进入编码阶段）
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
│   ├── ledger.ts            成本账本（纯函数：事件规范化 / 去重 / 聚合口径，T-002 已实现）
│   ├── ledger-store.ts      账本落盘（JSONL 追加 + 路径解析，T-002 已实现）
│   ├── collector.ts         Pi 事件 → 账本事件映射（T-002 已实现）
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

## 账本落盘与口径（T-002）

### 存储位置

账本默认落在**项目工作目录**下（不是 `~/.pi/agent/`，不写任何凭证）：

```
<项目工作目录>/.pi/spendscope/ledger.jsonl
```

- 每行一条 JSON 事件（JSONL），单行追加写入；读取时跳过无法解析的坏行。
- 目录可用环境变量 `PI_SPENDSCOPE_DIR` 覆盖（相对路径按项目工作目录解析）；
  也可在代码里通过 `resolveLedgerDir({ cwd, env, dir })` 注入路径。

### 事件结构

```json
{
  "kind": "usage",
  "sessionId": "sess-1",
  "messageId": "resp:resp-42",
  "ts": "2026-12-10T10:00:00.000Z",
  "provider": "anthropic",
  "model": "claude-opus-5",
  "usage": { "input": 1000, "output": 200, "cacheRead": 500, "cacheWrite": 100 },
  "cost": { "total": 0.0123, "input": 0.005, "output": 0.004, "cacheRead": 0.002, "cacheWrite": 0.0013 },
  "currency": "USD"
}
```

`kind` 取 `usage`（普通模型调用）或 `compaction`（上下文压缩）。

### 去重与聚合口径

- **去重键 = `(sessionId, messageId)`**：重复写入**不累加、不报错**，返回 `duplicate` 标记；
  聚合阶段再次按去重键去重，双算不会发生（docs/02 §5「重复计数风险」）。
- **普通调用总额** = 全部 `usage` 事件的 `cost.total` 之和。
- **压缩成本单列**：`compaction` 事件有独立的计数与金额字段，**不混入**普通调用总额。
- **金额口径 = 目录估算**：金额来自 Pi 内置定价目录（`cost.totalFromProvider = false`），
  不是供应商真实账单；本插件所有金额一律按此口径解读。

### 采集来源

| Pi 钩子 | 记什么 |
|---|---|
| `message_end` | 每条带 `usage` 的消息 → 一条 `usage` 事件 |
| `session_compact` | 压缩完成后的 `compactionEntry.usage` → 一条 `compaction` 事件 |

> `session_before_compact` 不带用量数据（`CompactionPreparation` 里没有 `usage`），
> 因此只在压缩成功后落一条 `compaction` 事件，避免同一压缩被记两次。

## 花费展示：`/spend` 与状态栏（T-003）

### `/spend` 命令

```
pi-spendscope · 花费（目录估算）
今日总额：$1.00（2 次调用）
本会话总额：$0.25（1 次调用）
今日压缩（单列，不计入总额）：$0.50（1 次）
```

- 今日总额 / 本会话总额 = 普通模型调用（`usage` 事件）的 `cost.total` 之和，按去重键 `(sessionId, messageId)` 计入一次。
- **压缩成本单列**，不混入上面两个总额。
- 无记录时输出友好空态「今天还没有花钱记录。」，不报错。
- 金额口径一律是**目录估算**（`cost.totalFromProvider=false`），文案里已标注。

### 状态栏

- 落点：`ctx.ui.setStatus("pi-spendscope", "今日 $0.42 · 目录估算")`（key 稳定，避免与其他扩展冲突）。
- 刷新时机：每次 `message_end` / `session_compact` 落账后，以及执行 `/spend` 之后。
- 文本含「今日 $」字样，金额固定两位小数。

### 「今天」的定义（重要）

- **「今天」= 运行机器本地时区的自然日**（本地时间 00:00:00 起算）。
- 事件时间戳（ISO 字符串）按本地时区落到哪一天来判断是否计入今日。
- 纯函数 `lib/spend.ts` 的 `buildSpendReport(events, { today, sessionId })` 接受注入的「今天」，
  因此测试不依赖机器时区与当前时间。

### 金额展示精度

- 文案里的金额四舍五入到分（两位小数）；未舍入的精确值保留在 `buildSpendReport` 返回的
  `todayTotal` / `sessionTotal` 字段里（供后续对账任务 T-004 使用）。

## 与 Pi footer 对账（T-004）

### 两个口径：展示分层，对账合并

| 口径 | 用途 | compaction 是否进总额 | 实现 |
|---|---|---|---|
| **展示口径**（分层） | `/spend`、状态栏给人看的数字 | **否**，压缩成本单列一行 | `lib/ledger.ts` 的 `aggregate()` |
| **对账口径**（合并） | 和 Pi footer 比数字 | **是**，总额 = usage + compaction | `lib/reconcile.ts` 的 `reconcileTotal()` / `reconcile()` |

- Pi 的 footer（`footer.js` → `getSessionStats()`）把 usage 条目、assistant 消息、
  toolResult 用量以及 compaction / branch_summary 的用量**一起**加进 `usageTotals.cost`，
  所以只有「对账口径」能和 footer 直接比。
- 两个口径互不干扰：`aggregate()` 的既有语义与测试断言保持不变，
  对账合计是 `lib/reconcile.ts` 里**新增**的独立函数。

### 去重规则（两条同时生效）

1. **同一 `(sessionId, messageId)` 只计一次** —— 复用 `lib/ledger.ts` 的 `dedupKey`。
2. **层级归属** —— 子代理成本同时出现在父会话 transcript 与子会话文件，
   「遍历所有 session 文件求和」会双算。只要父会话 transcript 已经含子代理条目，
   子会话文件里的同一条目就不再计入。两种判定都实现、都可测：
   - **条目标记**：父会话条目带 `childSessionId`（它代表的子会话）→ 该子会话条目整体不计；
     子会话条目带 `parentSessionId`（它归属的父会话）→ 用父会话参与去重键，
     父会话那份优先（父 transcript 才是 Pi 自己的记账口径）。
   - **子会话清单**：子会话 id 出现在父会话的 `childSessionIds` 列表里 → 该子会话条目不再计入。

### 对账结果

`lib/reconcile.ts` 是纯函数模块，输入「一组会话的 usage 条目 + Pi footer 显示值」，
输出：插件算出的总额、footer 值、差额 `delta`、是否在容差内。

- 账本事件（`SpendEvent[]`）可用 `reconcileSessionsFromEvents()` 转成对账视图；
  父/子层级关系由调用方用 `childSessionIds` 或条目标记补充。

- 容差：`|delta| < 0.01`（USD）判为一致；超出容差时 `status = "mismatch"`，
  差额在文案里明确报「不一致」，不静默通过。
- 金额一律「目录估算」口径（`cost.totalFromProvider=false`），不是供应商真实账单。

## 开发：插件骨架（T-001）

仓库根目录即插件包根目录（`package.json` 的 `name` 为 `pi-spendscope`）：

```
package.json     # pi.extensions → ./index.ts；keywords 含 pi-package
index.ts         # 扩展入口：默认导出工厂函数（Pi ExtensionAPI）
lib/             # 内部纯逻辑模块（见 lib/README.md）
commands/        # 斜杠命令，每个命令一个文件（见 commands/README.md）
test/            # node:test 用例，入口 test/index.js
```

### 命令

| 命令 | 作用 |
|---|---|
| `node --version` | 需 v24 及以上（用 Node 原生类型剥离直接跑 `.ts`，免编译） |
| `node --test test/` | **项目约定的测试命令**（新增 `test/*.test.ts` 无需改入口，入口会自动收集） |
| `node --test test/xxx.test.ts` | 跑单个用例文件 |
| `npm test` | 等价于 `node --test test/` |
| `npm run typecheck` | 离线 typecheck 替代（见下） |
| `pi -e ./` | 在 Pi 里试用本地扩展 |

> 裸跑 `node --test`（不带路径）时，Node 既会发现 `test/index.js`、又会逐个发现
> `test/*.test.ts`，同一批用例会跑两遍（结果一致）。项目统一用 `node --test test/`。

### 依赖策略

- **零运行时依赖**：`dependencies` 与 `devDependencies` 均为空，不生成 lockfile，不联网装依赖。
- 宿主包 `@earendil-works/pi-coding-agent` 只作为 **optional peerDependency** 声明
  （Pi 运行时提供），仅用于 `import type` 取类型。
- **typecheck 替代方案**：本机没有可离线获得的 TypeScript（npm 缓存中无 `typescript` 包），
  因此不声明 `typescript` 依赖，改用 Node 原生类型剥离做离线检查：
  `node --eval "import('./index.ts').then(...)"`（校验 TS 语法与可擦除性）。
  它 **不做类型检查**；真正的类型检查需在装有宿主包的开发环境里用 `tsc` 跑。

## 文档索引

- [01 调研：poliora 与 inferopt](docs/01-调研-poliora-inferopt.md)
- [02 事实：Pi 扩展能力与数据落盘](docs/02-Pi-扩展能力与数据落盘.md)
- [03 竞品与差异化](docs/03-竞品与差异化.md)
- [04 插件设计方案](docs/04-设计方案.md)
- [05 里程碑与验收标准](docs/05-里程碑与验收.md)

## 下一步

1. 用户确认方案范围（是否包含 Batch 候选、是否做 HTML 报告、是否做 `/verify` 回放）。
2. M1 起手：先做只读的 `/spend` 账本，与 Pi footer 数字逐条对齐（误差 0）再往下做。
