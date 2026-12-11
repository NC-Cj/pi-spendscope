# lib/ —— 插件内部模块

按 `docs/04-设计方案.md` §6 的规划，这里放可复用的纯逻辑模块（每个模块一个文件）。
下表列出**当前实际存在**的全部 lib 模块（`ls lib` 一一对应，共 16 个）：

| 模块 | 职责（一句话） | 对应任务 |
|---|---|---|
| `attribution.ts` | 请求序列 + 账本金额 → 可解释的浪费 findings（prefix-drift / cold-start / model-switch 等，带证据字段）。 | T-007 |
| `batch.ts` | Batch（批处理）候选建议：只对「后台无人等待」的 call site 出 potential 建议（estimate 档）。 | T-012 |
| `budget.ts` | 预算阈值判定（80% 提醒 / 100% 超限）、提醒节流与预算报告文案（默认只提醒不阻断）。 | T-011 |
| `callsite.ts` | call site 归组键推断（三级优先级）+ 相邻请求归组 + 内存态前缀追踪器（无 IO）。 | T-006 |
| `callsite-v2.ts` | call site v2 归组（骨架 hash 为主干，≤40 字符，工具名只取摘要）+ 累积式请求的「追加 vs 改写」判定与前缀漂移降噪。 | T-027 |
| `collector.ts` | Pi 事件（`message_end` / `session_compact` / 请求捕获）→ 账本事件的宽松映射。 | T-002 |
| `ledger-store.ts` | 账本落盘：JSONL 追加写 + 路径解析（`PI_SPENDSCOPE_DIR` 可覆盖）。 | T-002 |
| `ledger.ts` | 账本核心纯函数：事件规范化、`(sessionId, messageId)` 去重、usage / compaction 分桶聚合。 | T-002 |
| `money.ts` | 金额自适应精度格式化（≥$0.01 两位 / ≥$0.0001 四位 / 更小六位）+ CSV 用精确格式化。 | T-026 |
| `prefix.ts` | 请求体规范化 + 前缀指纹 + 明文隔离 + 公共前缀 / 分叉字节偏移 / 易变内容分类。 | T-005 / T-006 |
| `pricing.ts` | 单价解析（Pi 内置目录 → 用户覆盖 → 兜底表）、tiers 长上下文档位与 deepseek 峰谷时段定价。 | T-008 |
| `reconcile.ts` | 对账口径合计（usage + compaction）+ 子代理 / compaction 去重 + 与 Pi footer 比对。 | T-004 |
| `report.ts` | md / csv / html 三格式报告导出与凭证脱敏（纯渲染 + 可选写盘）。 | T-010 |
| `savings.ts` | 节省额计算与三档分档（determined / estimate / potential），按 provider 分别实现。 | T-009 |
| `sessions.ts` | 扫描 Pi 会话目录、解析 JSONL、标注父子关系（只读，对账的输入源）；`collectReconcileInputScoped` 按 cwd 收敛对账范围。 | T-018 / T-025 |
| `scope.ts` | 对账范围层：按会话 header 的 cwd 过滤会话（大小写不敏感 + 路径归一），纯函数。 | T-025 |
| `spend.ts` | 今日 / 本会话花费汇总与文案格式化（含状态栏文案，纯函数）。 | T-003 |
| `verify.ts` | L1 确定性验证：工具调用参数逐项比对 + 缓存结构比对（纯本地、零外呼）。 | T-013 |
| `waste.ts` | 浪费归因展示层：报告构建 / 文案渲染 / Top3 widget / 提醒节流。 | T-014 |

约定：

- 零运行时依赖，只用 Node 内置模块（`node:fs` / `node:path` / `node:crypto` 等）。
- 纯函数优先，便于 `node --test` 直接单测；不得读 `~/.pi/agent/auth.json`，不得联网。
- 所有金额口径标注"目录估算"（`cost.totalFromProvider=false`）。
- 业务逻辑一律留在本目录，斜杠命令的 IO 与 Pi 交互放在 `commands/`，入口接线在 `index.ts`。

各模块的细节口径（与实现保持一致）：

- `ledger.ts`：纯函数（事件规范化、去重键、写入、聚合口径），无 IO。
- `ledger-store.ts`：默认落盘 `<项目工作目录>/.pi/spendscope/ledger.jsonl`。
- `collector.ts`：Pi 消息 / 压缩条目 → `SpendEvent` 的宽松映射。
  - 压缩事件的 provider / model 取值优先级：**opts > entry > 缺失**
    （`buildCompactionEvent(entry, sessionId, opts?)`，opts 由调用方用 `ctx.model` 补齐；
    Pi 的 `CompactionEntry` 本身没有 provider / model 字段）。
  - 两者都取不到时按现状记为占位符 `unknown`（金额口径不变），
    并在事件上置 `modelUnknown: true`（报告层据此显示「模型未知」）。
- `spend.ts`：「今天」= 本地时区自然日；`buildSpendReport` 接受注入的 `today` 与 `sessionId`，便于单测。
- `reconcile.ts`：两个口径互不干扰 ——
  - `aggregate()` 是**展示口径**（compaction 单列不混进 usage 总额）；
  - 对账口径（usage + compaction 合并，与 Pi footer 同口径）在本模块内单独提供。
  父 / 子层级关系需由调用方用 `childSessionIds` 或条目标记补充。
- `prefix.ts`（全部纯函数）：
  - `longestCommonPrefixBytes(a, b)` / `longestCommonPrefixBytesOfBuffers()`：最长公共前缀的 **UTF-8 字节数**；
  - `findDivergence(prevBytes, currBytes)`：首个差异字节位置（`offset` = `prefixBytes`），一侧是前缀时也能给出；
  - `analyzePrefix()`：在分叉定位之上判定分叉点附近是否易变内容（**不返回上下文原文**）；
  - `classifyVolatile(text)`：易变内容分类（`timestamp` / `uuid` / `absolute-path` / `autoincrement` / `unknown`）；
  - `serializePayloadBytes(payload)`：请求体的**原始**稳定字节（内存里比前缀用，**禁止落盘**）；
  - `allowsSnippet(mode)`：**只有 `full` 模式允许存内容片段**（hash 只存指纹与不含内容的骨架片段）。
- `callsite.ts`（无 IO）：
  - 归组键推断三级优先级：① 工具调用名 + id 前缀 → `tool:<name>:<id前8位>`；
    ② 请求体首 N 字节的稳定骨架 hash → `skeleton:<hash>`；③ 会话内相邻请求的时间聚类 → `time:<桶>`；
    显式传入 `callSite` 优先。
  - `groupByCallSite(requests)`：相邻且同键才归到一组。
  - `CallSiteTracker`：内存态追踪器（**按会话隔离**），只保留每个 call site 最近一次请求的字节串
    （**含明文，仅内存比较，不落盘**）。
- 落库字段（`SpendEvent` 可选字段）：`callSite` / `prefixBytes` / `divergenceOffset` / `divergenceReason`；
  hash 模式下**只**写这些结果，不写任何原文片段。
- `modelUnknown`（`SpendEvent` 可选字段）：模型未知标记，`true` = 模型取不到（`model` 为占位符 `unknown`）；
  模型已知时该字段缺省（不写 `false`），事件形状保持不变。
