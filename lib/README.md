# lib/ —— 插件内部模块

按 `docs/04-设计方案.md` §6 的规划，这里放可复用的纯逻辑模块（每个模块一个文件）：

| 计划模块 | 职责 | 对应任务 |
|---|---|---|
| `ledger.ts` | usage 事件写入、去重（`(sessionId, messageId)`）、聚合查询 | T-002 |
| `spend.ts` | 今日 / 本会话花费汇总与文案格式化（纯函数，可注入「今天」） | T-003 |
| `ledger-store.ts` | 账本落盘：JSONL 追加 + 路径解析（`PI_SPENDSCOPE_DIR` 可覆盖） | T-002 |
| `collector.ts` | Pi 事件（`message_end` / `session_compact`）→ 账本事件映射 | T-002 |
| `reconcile.ts` | 与 Pi footer 对账（对账口径合计 = usage + compaction）+ 子代理 / compaction 去重 | T-004 |
| `pricing.ts` | 单价解析（Pi 内置目录 → 用户覆盖），tiers 处理 | T-008 |
| `prefix.ts` | 请求体规范化 + 前缀指纹 + **公共前缀 / 分叉字节偏移 / 易变内容分类** | T-005 / T-006 |
| `callsite.ts` | **call site 归组**（归组键推断三级优先级 + 相邻请求归组 + 内存态前缀追踪器） | T-006 |
| `attribution.ts` | finding 生成（prefix-drift / cold-start / model-switch 等） | T-007 |
| `savings.ts` | 节省额公式（按 provider 分实现）+ determined/estimate/potential 三档 | T-009 |
| `budget.ts` | 预算、阈值、提醒节流 | T-011 |
| `report.ts` | md / csv / html 导出 | T-012 |
| `verify.ts` | 回放 + 盲评 A/B + decisions 账本 | T-013 |

约定：

- 零运行时依赖，只用 Node 内置模块（`node:fs` / `node:path` / `node:crypto` 等）。
- 纯函数优先，便于 `node --test` 直接单测；不得读 `~/.pi/agent/auth.json`，不得联网。
- 所有金额口径标注"目录估算"（`cost.totalFromProvider=false`）。

本任务（T-001）只搭建骨架，故此目录暂时只有本说明文件。

T-002 起，`ledger.ts` / `ledger-store.ts` / `collector.ts` 已落地：

- `ledger.ts`：纯函数（事件规范化、去重键、写入、聚合口径），无 IO。
- `ledger-store.ts`：默认落盘 `<项目工作目录>/.pi/spendscope/ledger.jsonl`。
- `collector.ts`：Pi 消息/压缩条目 → `SpendEvent` 的宽松映射。

T-003 起，`spend.ts` 已落地：

- `spend.ts`：纯函数（今日/本会话汇总、金额格式化、`/spend` 文案、状态栏文案），无 IO。
- 「今天」= 本地时区自然日；`buildSpendReport` 接受注入的 `today` 与 `sessionId`，便于单测。

T-004 起，`reconcile.ts` 已落地：

- `reconcile.ts`：纯函数（去重、对账口径合计、与 footer 比对、对账文案），无 IO。
- 两个口径：`aggregate()` 是**展示口径**（compaction 单列不混进 usage 总额）；
  `reconcileTotal()` 是**对账口径**（usage + compaction 合并，与 Pi footer 同口径）。二者互不干扰。
- `reconcileSessionsFromEvents()` 把账本事件（`SpendEvent[]`）转成对账视图；
  父/子层级关系需由调用方用 `childSessionIds` 或条目标记补充。

T-006 起，`prefix.ts` 增加前缀对比能力、`callsite.ts` 已落地：

- `prefix.ts` 新增（全部纯函数）：
  - `longestCommonPrefixBytes(a, b)` / `longestCommonPrefixBytesOfBuffers()`：最长公共前缀的 **UTF-8 字节数**；
  - `findDivergence(prevBytes, currBytes)`：首个差异字节位置（`offset` = `prefixBytes`），一侧是前缀时也能给出；
  - `analyzePrefix()`：在分叉定位之上判定分叉点附近是否易变内容（**不返回上下文原文**）；
  - `classifyVolatile(text)`：易变内容分类（`timestamp` / `uuid` / `absolute-path` / `autoincrement` / `unknown`）；
  - `serializePayloadBytes(payload)`：请求体的**原始**稳定字节（内存里比前缀用，**禁止落盘**）；
  - `allowsSnippet(mode)`：**只有 `full` 模式允许存内容片段**（hash 只存指纹与不含内容的骨架片段）。
- `callsite.ts`（无 IO）：
  - 归组键推断三级优先级（docs/04 §3.1 第 4 步）：① 工具调用名 + id 前缀 → `tool:<name>:<id前8位>`；
    ② 请求体首 N 字节的稳定骨架 hash → `skeleton:<hash>`；③ 会话内相邻请求的时间聚类 → `time:<桶>`；
    显式传入 `callSite` 优先。
  - `groupByCallSite(requests)`：相邻且同键才归到一组。
  - `CallSiteTracker`：内存态追踪器（**按会话隔离**），给每次请求算出归组键 + 与同 call site 上一请求的
    `prefixBytes` / 分叉偏移 / 易变分类；只保留最近一次请求的字节串（**含明文，仅内存比较，不落盘**）。
- 落库字段（`SpendEvent` 可选字段）：`callSite` / `prefixBytes` / `divergenceOffset` / `divergenceReason`；
  hash 模式下**只**写这些结果，不写任何原文片段。
