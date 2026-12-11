# pi-spendscope —— Pi 原生「花费记录 + 浪费归因」插件

把 **poliora**（local-first AI 用量与成本管控）的账本/预算能力，和 **inferopt**
（从本地日志里找出「钱花在哪、为什么白花」）的归因能力，适配成 **Pi 原生插件**：
长在 Pi 的状态栏与斜杠命令里，回答的不只是「我花了多少钱」，而是
「**哪一次请求、因为什么原因白花了，改成什么样能省多少**」。

---

## 三条纪律（首屏）

### ① 只读本地

- **不读** `~/.pi/agent/auth.json`，**不写** Pi 会话文件（`~/.pi/agent/sessions/**` 只读不写）。
- **不联网、不外传**：全部代码没有任何 HTTP 客户端，价格目录来自本机文件。
- 只写插件自己的东西：账本 `<项目工作目录>/.pi/spendscope/ledger.jsonl`（可用 `PI_SPENDSCOPE_DIR` 改位置），
  以及你显式调用 `/export` 时指定的报告文件。

### ② 目录估算口径

- 所有金额都来自**本地价格目录**（Pi 的 `models-store.json` / `pi-ai` provider data / 你自己的 `prices.json`），
  统一以 `cost.totalFromProvider = false` 计算，**不是供应商账单真值**。
- 因此每一处金额展示都标注「**目录估算**」（命令文案、状态栏、报告均如此）。
- 价格来源逐条标注（`user-override` / `pi-catalog` / `models-dev` / `fallback`），取不到时如实标 `fallback`，不假装精确。

### ③ 不阻断请求

- 默认**不自动切模型**、**不自动改缓存参数**、**不拦截 / 不修改**发给模型的请求体。
- 捕获钩子只**观察**：读到的请求体仅用于本地指纹与归因，绝不回写请求 payload。
- 预算默认「**只提醒不阻断**」：`/budget enforce` 默认关闭，需二次确认才开启；开启后也只提示与记录，
  **不会真正中断 Pi 的请求流**（插件不接管请求发送）。

---

## 安装与加载

仓库根目录即插件包根目录（`package.json` 的 `name` 为 `pi-spendscope`）。

```bash
# 本地试用（一次性加载，不写用户目录）
pi -e ./

# 全局安装（在 ~/.pi/agent/settings.json 写入包声明）
pi install ./

# 查看已安装的包
pi list

# 卸载（source 与安装时一致）
pi remove ./
```

不想改用户级 `settings.json` 时，可以用 Pi 的**全局扩展目录**（推荐给 pi-web 用户）：

```bash
# 方式 A：符号链接（仓库改动即时生效，推荐开发期）
ln -s "$PWD" ~/.pi/agent/extensions/pi-spendscope
# Windows：mklink /J "%CD%" "%USERPROFILE%\.pi\agent\extensions\pi-spendscope"

# 方式 B：复制快照（适合发布）
mkdir -p ~/.pi/agent/extensions/pi-spendscope
cp -r ./index.ts ./lib ./commands ./package.json ~/.pi/agent/extensions/pi-spendscope/

# 卸载：删掉链接或目录
rm -rf ~/.pi/agent/extensions/pi-spendscope
```

> 方式 A 的链接目标是仓库根目录，Pi 按包根 `package.json` 的 `pi.extensions` 清单加载入口；
> 开发期只需 `git pull`，扩展即更新，无需重装。

> pi-web 与 pi CLI 共用同一个 `agentDir`（默认 `~/.pi/agent`）和同一套扩展加载器，
> 因此上面两种方式**在 pi-web 里同样生效**：斜杠命令、状态栏与 Top3 widget 都能用，
> 不需要切到 CLI。（例外：pi-web 的 chat-only 模式与部分子代理会话不加载普通扩展。）
> 账本按会话工作目录隔离，落盘在 `<cwd>/.pi/spendscope/ledger.jsonl`。

包清单（`package.json`）：

```json
{
  "keywords": ["pi-package", "pi-extension"],
  "pi": { "extensions": ["./index.ts"] }
}
```

- `keywords` 含 `pi-package` → 该包可被 Pi 包机制发现。
- `pi.extensions` 指向入口 `./index.ts`（路径相对包根），Pi 按此清单加载扩展。
- `dependencies` / `devDependencies` **均为空**：零运行时依赖，不生成 lockfile，不联网装依赖。
- 宿主包 `@earendil-works/pi-coding-agent` 只声明为 **optional peerDependency**（由 Pi 提供），仅用于 `import type` 取类型。
- 需要 **Node ≥ 24**：直接用 Node 原生类型剥离跑 `.ts`，免编译。

加载成功后，插件会在 Pi 状态栏注册 `pi-spendscope` 状态项；发出第一条带 `usage` 的消息后，
状态栏显示「今日 $0.42 · 目录估算」（当期无数据时显示 $0.00）。也可以随时用 `/spend` 验证插件是否已加载。

---

## 命令清单

| 命令 | 作用 | 关键口径 |
|---|---|---|
| `/spend` | 今日 / 本会话花费；压缩成本**单列**不混入总额 | 目录估算 |
| `/waste` | 浪费归因 findings（含证据）+ Top3 浪费点 widget；同一 call site 只提醒一次 | 目录估算；potential 类金额**不可引用** |
| `/capture off\|hash\|full` | 切换请求捕获模式（拿到前后两次请求时追加分叉上下文） | 默认 `hash`（只存指纹） |
| `/reconcile` | 把插件账本与 Pi footer 对账：插件总额 / footer 值 / 差额 | 合并 usage+compaction；容差 `$0.01` |
| `/budget` | 日 / 月预算：额度、已用、剩余、状态、提醒与**月度外推** | 额度只来自环境变量；`enforce` 默认关、需二次确认 |
| `/export [dir]` | 把花费与浪费点导出成 **md / csv / html** 三份文件并回显路径 | 导出内容**脱敏**（`sk-` → `***`）、HTML 转义 |
| `/verify [id]` | L1 确定性比对：工具参数逐项比对 + 缓存结构等价判定 | 纯本地只读，**外呼 0 次**；无 id 时列出候选 |

### `/spend`

```
pi-spendscope · 花费（目录估算）
今日总额：$1.00（2 次调用）
今日压缩（单列，不计入总额）：$0.50（1 次）
本会话总额：$0.25（1 次调用）
本会话压缩（单列，不计入总额）：$0.10（1 次）
```

- 今日总额 / 本会话总额 = 普通模型调用（`usage` 事件）的 `cost.total` 之和，按去重键 `(sessionId, messageId)` 只计一次。
- 压缩成本单列一行。账本为空时给友好空态「今天还没有花钱记录。」，不报错。
- 实际行序为「今日总额 → 今日压缩 → 本会话总额 → 本会话压缩」；两行压缩只在当期确有压缩记录时出现。
- 「今天」= 运行机器**本地时区**的自然日。

### `/waste`

```
pi-spendscope · 浪费归因（目录估算）
受影响金额合计：$0.80 · 确定节省额：$0.30 · potential（不可引用）：$0.50
共 2 条 finding（按金额影响降序）：
1. [prefix-drift · 前缀漂移] call site: src/a.ts:12
   字节偏移: 1024 · 时间: 2026-12-10T10:00:00.000Z
   金额影响: $0.30 · 置信: high · provider/model: anthropic/claude-opus-5
   证据: ...
```

- 每条 finding 都带证据（call site、字节偏移、时间、金额影响、置信度）。
- `potential` 类（批处理 / 合并请求等依赖假设的建议）标注 `doNotQuote`，**不计入确定节省额**。
- 同时渲染 widget「pi-spendscope · Top3 浪费点（目录估算）」。
- 文案末尾附「压缩成本（单列，不计入上面的总额）」一行及逐条压缩记录；压缩条目能归因到模型时显示模型名，
  **取不到时显示「模型未知」**（不把 `unknown` 占位符当模型名展示）。

### `/capture`

- `/capture`（无参数）查看当前模式；`/capture off|hash|full` 切换。
- 默认 **hash**：只存指纹（请求体哈希 + **不含内容的**归一化骨架片段），账本里不会出现 prompt 明文。
- **full**：回执明示「**将保留请求体片段**」，账本事件标记 `containsPlaintext=true`——明文只在本地文件里。
- **off**：完全不捕获（不写指纹、不写片段）。
- 模式持久化在环境变量 `PI_SPENDSCOPE_CAPTURE`（非法值一律回落 `hash`）。
- 分叉上下文（分叉偏移 / 易变原因 / 片段）只在**同时拿到前后两次请求 payload** 时才追加到回执；
  `hash` 模式只输出偏移与易变原因，`full` 才追加片段并标 `containsPlaintext=true`。
- ✅ **已接线**：插件在 `before_provider_request` 钩子里用**内存缓冲**留存最近两次请求体（仅内存，
  **不落盘、不进账本**），`/capture` 回执时惰性读取。所以连发两次消息后再执行 `/capture`，
  就能看到「分叉偏移 N 字节（公共前缀 M 字节）· 易变内容：是（timestamp）」。
  `off` 模式连内存都不留存。

### `/reconcile`

```
pi-spendscope · 对账（目录估算）
插件总额：$3.20（普通调用 $2.70 + 压缩 $0.50）
Pi footer 值：$3.20
差额：$0.00 → 一致（容差 $0.01 内）
范围：仅统计当前目录的会话（cwd=D:/work/proj）
口径：目录估算（cost.totalFromProvider=false）；对账合并 usage+compaction；容差 $0.01
```

- 读 Pi 会话目录（默认 `~/.pi/agent/sessions/`，**只读**），按父子关系去重，避免子代理成本双算。
- **范围按当前工作目录收敛**：会话目录里躺着所有项目的会话，因此只统计会话 header 里 `cwd`
  与当前目录一致的会话（路径比较大小写不敏感、归一化分隔符）；没有 `cwd` 信息的老会话默认保留。
  不做这一步时，独立目录实测会把全机会话的钱算成本项目的花费。
- footer 值来源：显式注入 → 环境变量 `PI_SPENDSCOPE_FOOTER_TOTAL`；都拿不到时输出「footer 值不可得，已跳过对账」，**不假装一致**。
- 差额 ≥ `$0.01` 显式报「不一致」；差额按**原始数值**比较，不会因为金额被舍成 `$0.00` 而「假一致」。

### `/budget`

```
pi-spendscope · 预算（目录估算）
周期：今日（day:2026-12-10）
额度：$5.00
已用：$4.20（84%）
剩余：$0.80
状态：已达 80% 提醒阈值（只提醒，不阻断请求）
```

- 达到 80% 阈值提醒一次，同一阈值连续触发**不重复刷屏**；超限（100%）另行提醒一次。
- 额度只来自环境变量：`PI_SPENDSCOPE_BUDGET_DAILY`（今日）/ `PI_SPENDSCOPE_BUDGET_MONTHLY`（本月）；
  命令参数只用来选择展示周期（`daily` / `monthly`），**不接受数字额度**。
- **只提醒不阻断**：默认 `enforce=false`，超限也不会挂起请求、不改请求参数。
- **`enforce` 需二次确认才生效**：`/budget enforce on` 第一次只回执「请再执行一次确认」并保持关闭，
  第二次才真正开启；`/budget enforce off` 立即关闭。开启状态持久化在 `PI_SPENDSCOPE_BUDGET_ENFORCE`。
  ⚠️ 开启后插件**只提示与记录**超限，**不会真去中断 Pi 的请求流**（插件不接管请求发送）。
- **月度外推**：按本月已观测天数给出日均与外推月度金额，文案形如 `×31 based on 6 days observed`；
  观测天数不足 1 天时**不外推**，改为提示「观测数据不足，暂不外推」。
- 额度未设置（额度 ≤ 0 视为未设置）时，输出会附带「未设置预算额度」提示并列出对应的环境变量。
- 「已用」与 `/spend` 的「今日总额」同口径（只算 `usage` 桶，压缩成本不计入预算）。

### `/export`

```
pi-spendscope · 已导出（目录估算）
Markdown：D:/path/.pi/spendscope/exports/spendscope-report.md
CSV：D:/path/.pi/spendscope/exports/spendscope-report.csv
HTML：D:/path/.pi/spendscope/exports/spendscope-report.html
金额合计：$1.00 · 浪费点 2 条
```

- 默认输出目录 `<cwd>/.pi/spendscope/exports/`，可用 `/export <目录>` 指定，
  或用 `PI_SPENDSCOPE_EXPORT_DIR` 覆盖。
- 三份文件都经过脱敏（`sk-`、`xox*-`、`ghp_`、`AKIA…`、`AIza…`、`Bearer …`、私钥块、长 base64 → `***`）；
  HTML 额外转义 `<` `>` `&`，不会出现未转义的 `<script`。
- 三份文件都含「压缩条目」区块（逐条压缩记录：时间 / 模型 / 金额）；模型取不到时显示**「模型未知」**。
- 账本为空时也能导出（空表 + 友好提示），不报错。

### `/verify`

```
pi-spendscope · L1 确定性比对（目录估算）
对照记录：cap:xxxx（sha256:abcd…）
逐项结果：请求结构（归一化骨架）／缓存结构（stablePrefixFingerprint ← 账本 requestHash）
结论：一致
差异明细：无
外呼：0 次
```

- `/verify <id>`：按 `requestHash` 或 `messageId` 找记录，做 L1 确定性比对，输出
  「一致 / 不一致（N 处差异）/ 结构一致、指纹不同 / 证据不足（inconclusive，不下断言）」。
- 命中差异时逐条给出**差异字段名**（如 `messages[0].role`）与差异类型
  （`missing` / `extra` / `type-mismatch` / `value-mismatch`）。
- hash 模式下的骨架片段可能非完整 JSON：两侧片段被截断且文本相同 → 判「一致（截断，完整结构未验证）」；
  被截断且内容不同 → 判**「结论：证据不足（inconclusive）」**并给首个分叉字节偏移，**绝不硬判「不一致」**。
- 无该 id 时给「未找到 id=xxx 的记录」并列出最近 5 条候选，不抛错。
- 硬约束：纯本地只读账本，**不发任何网络请求、不回放、不盲评、不写 decisions.jsonl**。

---

## 状态栏

- 落点：`ctx.ui.setStatus("pi-spendscope", "今日 $0.42 · 目录估算")`（key 稳定，避免与其他扩展冲突）。
- 文本形如 `今日 $0.42 · 目录估算`：含「今日 $」，口径标注保留在文案里；金额按量级**自适应精度**（≥`$0.01` 两位、≥`$0.0001` 四位、更小六位），小额不再显示成 `$0.00`。
- 刷新时机：每次 `message_end` / `session_compact` 落账后，以及执行 `/spend` 之后。

---

## 数据文件位置

| 内容 | 位置 | 说明 |
|---|---|---|
| 账本 | `<项目工作目录>/.pi/spendscope/ledger.jsonl` | 每行一条 JSON 事件；可用 `PI_SPENDSCOPE_DIR` 改目录 |
| Pi 会话（**只读**） | `~/.pi/agent/sessions/` | `/reconcile` 扫描用；可用 `PI_SPENDSCOPE_SESSIONS_DIR` 覆盖 |
| 价格目录 | `PI_SPENDSCOPE_MODELS_STORE` 指向的文件或目录 | Pi 的 `models-store.json` / `pi-ai` provider data JSON |
| 用户覆盖价格 | `PI_SPENDSCOPE_PRICES` 指向的 `prices.json` | 覆盖内置目录，来源标 `user-override` |
| models.dev 副本 | `PI_SPENDSCOPE_MODELS_DEV` | 本地副本文件，不联网 |
| footer 对账值 | `PI_SPENDSCOPE_FOOTER_TOTAL` | 供 `/reconcile` 与 Pi footer 比对 |

### 环境变量

| 环境变量 | 作用 | 默认值 |
|---|---|---|
| `PI_SPENDSCOPE_DIR` | 账本目录 | `<项目工作目录>/.pi/spendscope` |
| `PI_SPENDSCOPE_CAPTURE` | 捕获模式：`off` / `hash` / `full` | `hash` |
| `PI_SPENDSCOPE_SESSIONS_DIR` | Pi 会话目录（**只读**，`/reconcile` 扫描用） | `~/.pi/agent/sessions` |
| `PI_SPENDSCOPE_FOOTER_TOTAL` | Pi footer 成本值（供 `/reconcile` 对账） | 未设置 → 对账跳过并说明「footer 值不可得」 |
| `PI_SPENDSCOPE_MODELS_STORE` | Pi 价格目录（`models-store.json` / pi-ai provider data JSON） | 自动探测本机目录 |
| `PI_SPENDSCOPE_MODELS_DEV` | models.dev 本地副本（不联网） | 未设置 |
| `PI_SPENDSCOPE_PRICES` | 用户覆盖价格表（`prices.json`，来源标 `user-override`） | 未设置 |
| `PI_SPENDSCOPE_BUDGET_DAILY` | 今日预算额度（USD 数字，容忍 `$` 与千分位） | 未设置（≤ 0 视为未设置） |
| `PI_SPENDSCOPE_BUDGET_MONTHLY` | 本月预算额度（USD 数字，容忍 `$` 与千分位） | 未设置（≤ 0 视为未设置） |

事件结构（`usage` 示例）：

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

- `kind` 取 `usage`（普通模型调用）、`compaction`（上下文压缩）或 `capture`（请求指纹事件）。
- `capture` 事件额外带 `requestHash` / `captureMode` / `prefixSnippet`（≤ 200 字节）/ `containsPlaintext` /
  `callSite` / `prefixBytes` / `divergenceOffset` / `divergenceReason`；`hash` 模式**不写任何明文**。
- 去重键 = `(sessionId, messageId)`：重复写入**不累加**，聚合阶段再次去重，双算不会发生。
- 报告导出（md / csv / html）由 `lib/report.ts` 渲染，由 `/export` 命令写出：疑似凭证
  （`sk-`、`xox*-`、`ghp_`、`AKIA…`、`AIza…`、`Bearer …`、私钥块、长 base64）一律替换为 `***`，
  HTML 会转义 `<` `>` 与 `&`。

---

## 目录结构

```
pi-spendscope/              插件包根目录
├── package.json            pi.extensions → ./index.ts；keywords 含 pi-package
├── index.ts                扩展入口：默认导出工厂函数（Pi ExtensionAPI）
├── lib/                    内部纯逻辑模块（见 lib/README.md）
│   ├── ledger.ts           事件规范化 / 去重 / 聚合口径
│   ├── ledger-store.ts     账本落盘（JSONL 追加 + 路径解析）
│   ├── collector.ts        Pi 事件 → 账本事件映射
│   ├── prefix.ts           请求体规范化 / 指纹 / 公共前缀与分叉偏移 / 捕获模式
│   ├── callsite.ts         call site 归组（显式 / 工具 / 骨架 / 时间四类来源）
│   ├── callsite-v2.ts      call site v2 归组（骨架 hash 主干，≤40 字符）+ 追加/改写判定
│   ├── money.ts            金额自适应精度格式化（≥$0.01 两位 / ≥$0.0001 四位 / 更小六位）
│   ├── attribution.ts      findings（前缀漂移 / 冷启动 / 模型切换 / TTL / 缓存未启用）
│   ├── batch.ts            Batch 候选（只对后台 call site，estimate 档）
│   ├── savings.ts          节省额计算与分档（determined / estimate / potential）
│   ├── budget.ts           日/月预算与提醒节流
│   ├── pricing.ts          单价解析（本地目录 → 用户覆盖 → 来源标注）+ tiers + 峰谷时段
│   ├── reconcile.ts        与 Pi footer 对账
│   ├── sessions.ts         会话文件采集与父子关系标注（+ 按 cwd 收敛对账范围）
│   ├── scope.ts            对账范围层（按会话 cwd 过滤，纯函数）
│   ├── spend.ts            今日 / 本会话花费汇总与文案（含状态栏文案）
│   ├── waste.ts            浪费报告 / widget / notify 节流
│   ├── report.ts           md / csv / html 导出与脱敏
│   └── verify.ts           验证（工具调用参数与缓存结构比对）
├── commands/               斜杠命令，每个命令一个文件（见 commands/README.md）
│   ├── spend.ts            /spend
│   ├── waste.ts            /waste
│   ├── budget.ts           /budget
│   ├── capture.ts          /capture
│   ├── reconcile.ts        /reconcile
│   ├── export.ts           /export
│   └── verify.ts           /verify
├── test/                   node:test 用例，入口 test/index.js
├── scripts/                rpc-harness.mjs：真机 RPC 验收脚手架
├── docs/                   调研与设计方案文档
├── LICENSE                 MIT 许可证
├── lib/README.md           lib 模块职责清单
└── commands/README.md      命令模块清单
```

---

## 开发与测试

| 命令 | 作用 |
|---|---|
| `node --version` | 需 v24 及以上（Node 原生类型剥离直接跑 `.ts`，免编译） |
| `node --test test/` | **项目约定的测试命令**（新增 `test/*.test.ts` 无需改入口，入口会自动收集） |
| `node --test test/xxx.test.ts` | 跑单个用例文件 |
| `npm test` | 等价于 `node --test test/` |
| `npm run typecheck` | 离线 typecheck 替代：`node --eval "import('./index.ts')…"`（校验 TS 语法与可擦除性，**不做类型检查**） |

- 零依赖：`node --test` + `node:assert`，不联网装依赖（需要哈希时用 `node:crypto`）。
- 真正的类型检查需在装有宿主包的开发环境里用 `tsc` 跑。

---

## 隐私与免责

- 插件**只读本地**数据，**不联网、不外传**；不读 `~/.pi/agent/auth.json`，不写 Pi 会话文件，
  不改 `~/.pi/agent/settings.json`，不改模型路由，不改缓存参数。
- 默认捕获模式 `hash` **不留任何 prompt 明文**；只有你显式 `/capture full` 时才会在本地账本里保留请求体片段，
  并在事件上标记 `containsPlaintext=true`。
- 所有金额为**目录估算**，与供应商账单可能存在差异；估算、节省额与 findings 仅供排查参考，
  **不构成账单、结算或任何财务依据**。`potential` 类金额依赖假设，不可直接引用。
- 插件不替你做决策：它只呈现证据与差额，改不改、怎么改由你决定。

---

## 背景与文档索引

调研得到的四条硬事实（完整版见 `docs/`）：

1. **成本数据不需要新建采集通道**——Pi 已在会话 JSONL 里逐条落盘 `usage`，并内置官方定价目录。
   差异化不在「算得更准」，而在**归因与可验证节省**。
2. **Pi 侧无法照搬 inferopt 的「前缀分叉定位」**，因为会话 JSONL 不记录发给模型的请求体；
   要做必须在进程内用扩展钩子 `before_provider_request` 捕获请求体。
3. Pi 生态已有的成本插件（pi-tokenburn、pi-usage-bar、pi-tracker 等十余个）形态高度同质化，
   **没有一个**做到「缓存未命中归因 + 定位到字节偏移 + 节省额分档可验证」。
4. 外部工具已原生支持 Pi（tokenatlas 直接读 `~/.pi/agent/sessions`）；
   护城河必须是 **Pi 进程内的实时性 + 前缀级证据 + 可回放验证**。

| 文档 | 内容 |
|---|---|
| [01 调研：poliora 与 inferopt](docs/01-调研-poliora-inferopt.md) | 两套系统的能力边界与可借鉴点 |
| [02 事实：Pi 扩展能力与数据落盘](docs/02-Pi-扩展能力与数据落盘.md) | 钩子语义、落盘位置、金额口径事实 |
| [03 竞品与差异化](docs/03-竞品与差异化.md) | 生态盘点与差异化定位 |
| [04 插件设计方案](docs/04-设计方案.md) | 目录结构、命令与 UI、隐私口径 |
| [05 里程碑与验收标准](docs/05-里程碑与验收.md) | 里程碑划分与逐条验收项 |
| [06 真机验收报告](docs/06-真机验收报告.md) | 真实 Pi 宿主下的 7 命令实测结果、真机缺陷与修复、Pi 宿主行为注意事项、费用结算 |
