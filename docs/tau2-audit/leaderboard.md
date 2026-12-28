# τ²-bench 官方核心榜单模型矩阵（core · Text retail/airline/telecom）

> **⚠️ 本表全部为上游官方已发布的参考分数，不是 ServiceCat 本地跑分，不是通过/SOTA 声明。**
> 适配器未运行官方云端评测、未提交轨迹、未调用计费模型；本地确定性结果见 `audit.md` §4.3，与本表严格隔离。
> 对外宣传口径：仅说明 **7 个可配置模型 / 8 条提交**，不得写成“通过”或“榜首”。

## 1. 来源与快照

![当前 Standard 主榜与本地适配分栏](../screenshots/harness-round10/tau2-standard-matrix.png)

[查看 ServiceCat 适配列](../screenshots/harness-round10/tau2-standard-adapter.png) · [动态模型 ID / Base URL 映射](../screenshots/harness-round10/tau2-binding.png) · [窄屏英文状态](../screenshots/harness-round10/tau2-standard-mobile-en.png)

| 项 | 值 |
|---|---|
| 官方来源（唯一采信） | https://github.com/sierra-research/tau2-bench |
| 记录 commit | `9daa383b5fe51615248e320759c86a9e100ba5fa` |
| 榜单核对日 | 2026-12-27 |
| 上游数据路径 | `web/leaderboard/public/submissions/`（`manifest.json` + 各目录 `submission.json`） |
| 本地快照 | `data/tau2/leaderboard/manifest.json`、`data/tau2/leaderboard/submissions/<dir>/submission.json` |
| 生成产物 | `data/tau2/leaderboard-core.json` |
| 提取/投影模块 | `server/tau2/leaderboard.ts`、`server/tau2/leaderboardMatrix.ts` |
| 构建脚本 | `scripts/tau2/build-leaderboard.ts` |
| 路由（只读，不调模型） | `GET /api/tau2/leaderboard`（`server/tau2/leaderboardRoutes.ts`） |

采信纪律：只认上述 Sierra 上游；AgentClash 等第三方 tau-style 规则与榜单不计入本表（见 `audit.md` §1 外部参考核实）。

## 2. 主矩阵：current Standard（8 提交 / 7 模型）

纳入规则：`group=current`、`submission_type=standard`、retail/airline/telecom 三域**全部**有非空结果。整体 `overall` 为三域对应 Pass^k 的未加权均值（三域各 50 任务，等权均值等价于任务加权均值），任一域缺数据则 overall 为 null。

按 overall Pass^1 降序（官方参考分，核对日 2026-12-27）：

| # | 显示名 | 组织 | overall Pass^1 | 显式 API 模型 ID | 部署 | 用户模拟器 | 备注 |
|---:|---|---|---:|---|---|---|---|
| 1 | Qwen3.5-397B-A17B | Alibaba Cloud | 87.9 | `null`（未明示，不猜） | self-hosted vLLM | gpt-5.2 | thinking enabled；温度 1.0 / top_p 0.95 |
| 2 | Claude Opus 4.5 | Anthropic | 85.3 | `null`（未明示，不猜） | — | gpt-5.2 | AllTools 检索（BM25 + text-embedding-3-large + sandboxed shell） |
| 3 | GPT-5.2 | OpenAI | 84.8 | `null`（未明示，不猜） | — | gpt-5.2 | AllTools 检索 |
| 4 | Gemini 3 Flash | Google | 83.5 | `vertex_ai/gemini-3-flash-preview` | — | gpt-5.2 | reasoning_effort high；Seed 123 |
| 5 | Gemini 3 Pro | Google | 82.5 | `vertex_ai/gemini-3-pro-preview` | — | gpt-5.2 | reasoning_effort high |
| 6 | GLM-5 | Zhipu AI | 81.0 | `null`（未明示，不猜） | — | gpt-5.2 | thinking enabled；温度 1.0 / top_p 0.95 |
| 7 | Claude Sonnet 4.5 | Anthropic | 76.4 | `claude-sonnet-4-5-20250929` | — | gpt-5.2 | extended thinking enabled；Seed 300 |
| 8 | GPT-5.2（reasoning none 变体） | OpenAI | 61.6 | `null`（未明示，不猜） | — | gpt-5.2 | reasoning_effort none；检索 `qwen_embeddings` |

去重模型数：**7**；提交数：**8**（第 3、8 条同为显示名 “GPT-5.2”，none 为变体）。

### 模型身份纪律（供模型 UI 接入）

- 官方 `submission.json` 只有显示名 `model_name` 与组织标签 `model_organization`，**多数不提供 provider API 模型 ID，也不提供可直接调用的公开 endpoint**。
- API ID 只在 `methodology.notes` 出现显式令牌时原样收录：`vertex_ai/<id>`、括号内 `claude-<id>`；其余条目 `apiModel=null`、`apiModelStatus=unknown`，**不得**把显示名小写连字符化冒充真实模型 ID。
- `custom` 提交是 agent 系统（`agentSystem=true`、`callableModel=false`），不得伪装成可直接调用的单模型。
- `announcementUrl` 仅为营销/发布链接，**不是**可调用 endpoint；本矩阵 8 条均无可直接调用的公开 endpoint（`primaryNoCallableEndpoint=8`）。
- 显式 ID（3 条）：`vertex_ai/gemini-3-flash-preview`、`vertex_ai/gemini-3-pro-preview`、`claude-sonnet-4-5-20250929`。
- 缺 API ID（5 条）：Qwen3.5-397B-A17B、Claude Opus 4.5、GPT-5.2、GLM-5、GPT-5.2（none 变体）。
- 缺公开可调用 endpoint：全部 8 条；接入时需用户自行提供 base URL / 项目端点与鉴权。

### Vertex 原生适配与凭据边界

两条 Gemini 均绑定 `provider=vertex`、`protocol=vertex-native`。原生请求使用 [Vertex inference API](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/inference) 的 `generateContent` / `streamGenerateContent?alt=sse`，路径模型 ID 去掉官方 `vertex_ai/` 前缀，但审计和矩阵仍保留原 ID。请求/响应覆盖 `systemInstruction`、`contents`、`generationConfig`、candidates 与 `usageMetadata`；仅 STOP 类结束计成功，长度和内容策略异常不会把部分文本计为有效答案。

完整 Base URL 必须已包含用户自己的项目与地域；凭据栏只接收已签发 OAuth access token，应用不交换或刷新。loopback 仅验证本机协议契约，没有真实 Vertex 授权、费用、延迟或官方跑分证据，`realConnected=false` 不变。Vertex 当前只可绑定客服 Agent；官方模拟器仍为独立 GPT-5.2，Vertex simulator 绑定在写状态前明确 409。

## 3. 扫描证据与排除项（不混入主矩阵）

全量扫描结果保留在 `leaderboard-core.json` 的 `scanEntries`（25 条含任一核心域结果）与 `excluded`（38 条），供审计与排除视图，**不提升到主矩阵**：

| 排除原因 | 数量 | 说明 |
|---|---:|---|
| `banking-only` | 21 | 仅 banking_knowledge 有结果，无核心域分数 |
| `partial-core` | 5 | 仅覆盖部分核心域（含 RAFT-30B-A3B 仅 retail；4 条 legacy 仅 retail+airline） |
| `legacy` | 12 | 历史版本提交（0.1.3 / original tau-bench 等），与 current 不跨版本比大小 |

- 版本隔离：条目按 current/legacy 分组并打 `benchmarkVersion` 标签；**不跨 0.1.3 / 1.0.1 / 2.0 排名或比大小**。
- 语音（voice / voice-v1 / voice-v2）目录与 `A_EXAMPLE` demo 不在 core 扫描范围。
- RAFT-30B-A3B（`raft-30b-a3b_neu_2026-04-29`）：custom、仅 retail 结果，列入 `partial-core`，不进主矩阵。

## 4. 条目血缘与指标口径

每条主矩阵记录保留：

- 各域 `retail / airline / telecom` 的 `pass_1..4` 与 `cost`；`overall` 的 `pass_1..4` 与均值 cost。
- 血缘字段：`benchmarkVersion`、`evaluationDate`、`submissionDate`、`userSimulator`、`trials`、`seed`、`agentReasoningEffort`、`temperature`、`topP`、`retrievalConfig`、`notes`（官方备注原文，未改写）。
- `references[]`、`sourceFile`（相对快照根）、`sourceHash`（submission.json 的 sha256，可复算）。

评测口径（与上游 `docs/evaluation.md` 对齐，详见 `audit.md` §5）：

- 奖励按 `reward_basis` 各组件**累乘**；`agent_stop`/`user_stop` 之外的提前终止记 0。
- DB 校验在全新 gold 环境回放参考动作得到**目标端态**；等价端态即通过，不要求逐步复刻参考动作序列。
- `ACTION` 仅在 basis 含 ACTION 时计入奖励；否则只作诊断信息。
- Pass^k 是 **k 次全通过**（合取，奖励严格等于 1.0），不是 pass@k（至少一次通过）；errored 试验移出分母。
- 本表 `overall` 为官方站点口径的三域未加权均值，不等同于适配器本地跑批的 Pass^k。

## 5. 用户模拟器独立配置检查

- 主矩阵 8 条的 `userSimulator` 均为 `gpt-5.2`；这是**被测代理之外**的模拟器模型，与代理模型 ID 分开记录。
- 适配器模拟器契约（`server/tau2/simulator.ts`）独立校验：无模型/无 key → 确定性脚本用户；继承代理模型前必须通过 chat 兼容协议校验；Responses-only 模型（`o3`、`o4-mini`、`o4-mini-deep-research`）继承到 chat/completions 被拒绝。
- 接入 gpt-5.2 作为用户模拟器时，需在该契约下单独配置并校验其传输协议，不得默认继承代理提供商。

## 6. 复跑命令

```sh
cd /Users/frank/workplace/service_cat
# 从 vendored 快照重建矩阵（可复跑，记录上游 commit 与逐文件哈希）
npx tsx scripts/tau2/build-leaderboard.ts
# 也可指向上游检出目录复核：--upstream <checkout>/web/leaderboard/public/submissions

# 矩阵契约测试 + 投影测试 + 既有闭环测试
npx tsx --test tests/tau2/leaderboard.test.ts
npx tsx --test tests/tau2/leaderboard-matrix.test.ts
npx tsx --test tests/tau2/*.test.ts
npx tsc --noEmit
```

## 7. 尚未实现的官方联调边界

- 本表仅投影上游**已发布**分数；适配器未接入官方 Python 评测器、真实领域环境与 LLM judge，不能复现或核验这些分数。
- 未提交轨迹、未生成官方 submission 包、未做私有轨迹校验；无官方云端调用。
- 模型 UI 接入时，缺 API ID / endpoint 的条目必须由用户补全 provider 与鉴权；在真实探针成功前，`realConnected` 恒为 false，不得把参考分写成本地连通或本地成绩。
