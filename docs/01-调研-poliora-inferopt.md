# 01 调研：poliora 与 inferopt

调研时间：本次会话。来源：pypi / github 官方 README 与源码结构、官方定价页、公开检索。

---

## 1. poliora —— AI FinOps 工具包

- pypi `poliora` v0.5.1，MIT，作者 Boreltodjom，官网 poliora.com。
- 定位：**local-first** 的 AI 用量与成本管控应用（Python ≥ 3.11）。
- 能力集：
  - **记录**：用量事件（provider / model / tokens / 成本 / 来源）落本地。
  - **估费**：内置 `pricing.json` 价格表 + 模型目录，支持自定义供应商。
  - **报告**：json / csv / html 报告。
  - **预算**：按当前日均/月均外推做**月度预算投影**，`check --max-monthly` 超限退出码。
  - **建议（recommend）**：更便宜模型的路由建议、prompt 精简、缓存启用。
  - **模拟（simulate）**：候选路由的成本对比。
  - **配额预警（watch）**、**检测（detect）**：读取 Codex / Claude Code 的本地元数据。
  - **dashboard**：本地 `127.0.0.1:8787`。
- 值得继承的三条原则（也是本方案的价值观）：
  1. **估算是估计，不等于已省钱**；`projected` 与 `realized` 必须分开记。
  2. **不静默改路由**：只给建议，不自动切模型。
  3. **没有数据支撑就不下断言**：每条建议必须能指回原始请求/日志。

## 2. inferopt —— 找出"浪费在哪里"

- pypi `inferopt` v0.11.1，MIT，作者 Sagar Dubey（github sagardubey473/inferopt）。
- 定位：**local-only**，读取本地 JSONL 日志（每行 `{request, response, timestamp, latency_ms}`），
  按 **call site** 分组找浪费。
- finding 分类与置信度：
  | 类别 | 含义 | 风险 |
  |---|---|---|
  | `broken-cache` | 缓存该命中却没命中 | 零质量风险（纯算术） |
  | `unstable-prefix` | 稳定前缀被易变内容破坏 | 零质量风险 |
  | `enable-caching` | 没开缓存但可开 | 零质量风险 |
  | `batch-candidate` | 满足"无人等待"假设时可半价 | 假设依赖，Batch 全项 5 折且与缓存乘数叠乘 |
  | `tier`（what-if） | 换更便宜模型 | **假设**：质量可能下降，标 NEEDS VALIDATION |
- **前缀分叉定位算法（核心，值得完整继承）**：
  1. 规范化请求体 → 确定性序列化（字节串）。
  2. 同一 call site 的相邻两次请求求**最长公共前缀长度 L**。
  3. L 即分叉字节偏移 → 输出 A/B 上下文对照（示例：`prefix diverges at byte 373`，
     时间戳 `09:00:00Z` vs `10:00:00Z`）。
  4. 建议：把易变内容（时间戳、随机 id、路径）移到最后一个 cache breakpoint 之后。
- **节省额口径**：
  - 乘性复合而非相加（`COMBINED SAVINGS PER CALL SITE`）。
  - 三档总额：`zero-quality-risk` / `defensible today` / `potential (do-not-quote)`。
  - 月度数字按观测窗口外推，并打印外推倍数。
  - 缓存数学假定 **5 分钟 TTL**。
- **验证流程（replay）**：用**真实日志里的请求**跑候选模型；用**盲评 A/B 交替**呈现结果；
  先做确定性工具调用对比检查；`decide` 记入本地 ledger。
- 命令：`demo / analyze / ingest / report / callsites / proxy / replay / decide / ledger / purge`。
  其中 `proxy` 是本地 MITM 代理，用来捕获请求体。

## 3. 两者对 Pi 的适配性判断

| 能力 | poliora | inferopt | 在 Pi 中的可得性 |
|---|---|---|---|
| 成本记录 | ✅ 核心 | ➖ | **现成**：会话 JSONL 已有 usage + cost，且 Pi 有官方定价目录 |
| 预算投影 | ✅ | ➖ | 可做（读历史 + 日均外推） |
| 用量建议（换模型） | ✅ | ✅ tier | 可做：Pi 内置定价目录可直接算成本差 |
| 请求体捕获 | ➖ | ✅ 依赖本地代理 | **需扩展钩子 `before_provider_request`**（Pi 原生，优于代理） |
| 前缀分叉定位 | ➖ | ✅ 核心算法 | **可做**（同上，钩子内捕获 payload） |
| 缓存未命中归因 | ➖ | ✅ broken-cache | 可做：结合 Pi 的 cache 统计 + 我们自己的请求指纹 |
| 盲评回放验证 | ➖ | ✅ | 可做但成本高，建议做成可选命令 |
