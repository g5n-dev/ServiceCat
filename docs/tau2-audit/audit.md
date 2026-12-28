# τ²-bench 能力差距审计与可复跑适配（ServiceCat）

> **⚠️ 未运行官方云端榜单：本审计与全部结果来自本地确定性适配器、本地模拟环境、本地真实 ServiceCat 工作区与模拟用户。**
> **本目录不构成 τ²-bench 官方分数，不包含官方榜单提交，也未做私有轨迹校验。**
> 官方成绩只能由上游 Python 评测器、真实领域环境与 LLM judges 在官方流程下产生。

## 1. 上游来源与 commit 记录

| 项 | 值 |
|---|---|
| 官方来源（唯一采信） | https://github.com/sierra-research/tau2-bench |
| 记录 commit | `9daa383b5fe51615248e320759c86a9e100ba5fa` |
| commit 日期 | 2026-12-18 08:41:10 -0800 |
| 获取方式 | shallow clone 到仓库外的审计目录 `/Users/frank/workplace/.tau2-bench-upstream/tau2-bench`，**未**把上游代码拷入本仓库源码树 |
| Bundled 快照 | `data/tau2/`（5 个 benchmark 帧 + 各领域任务集快照 + `mock` 领域 db/user_db/policy），逐文件 sha256 见 `data/tau2/upstream-manifest.json` |
| 适配器版本 | `0.1.0-deterministic`（见 `server/tau2/provenance.ts`） |

采信纪律：只读取上述上游仓库的实际代码；未把任何同名第三方项目、本仓库自带的规则样例或历史用例当作官方任务或官方成绩。

### 上游任务/帧规模（在记录 commit 上实测）

| 领域 | 上游任务数 | 本地 vendored 校验数 | 适配器环境状态 |
|---|---:|---:|---|
| mock | 10 | 10 | 已接入（本地确定性环境） |
| airline | 50 | 50 | 任务集已 vendored 并 schema 校验；Python 环境未接入 |
| retail | 114 | 114 | 任务集已 vendored 并 schema 校验；Python 环境未接入 |
| telecom | 2285 | 20（`tasks_small.json` 抽样） | 全量 `tasks_full.json` 未 vendored；Python 环境未接入 |
| banking_knowledge | 97 | 97 | 任务集已 vendored 并 schema 校验；检索管线未接入 |
| intake | 200 | 200 | 脚手架任务库已 vendored 并 schema 校验； elicitation 环境未接入 |

benchmark 帧：`text-v1`（18 cells）、`voice-v2`（18 cells）、`voice-v1`（3 cells）、`voice-v2-banking`（6 cells）、`voice-v2-entity`（6 cells）。

### 外部参考核实（非官方，不计入成绩）

- 仓库：<https://github.com/agentclash/agentclash>，记录提交 `557d722c936101f144c391dadf52a7ee692ea2b3`（2026-12-25T07:04:21Z）。
- 经核实：该提交**不含** Sierra τ² 官方接入；`customer-support-policy` 仅为 tau-style 自拟规则，不是上游官方任务、字段或评分。
- 其用户模拟器文档 `docs/challenge-packs/user-simulator.md:49-70` 的口径：默认继承 agent 的 provider/model，可用 `gpt-4o-mini` 显式覆盖；`o3` / `o4-mini` / `o4-mini-deep-research` 属 Responses-only，继承到 chat/completions 用户模拟器会在调用时失败。该口径已在本适配器的模拟器契约中以协议校验固化（见 §2「用户模拟」与 §4.4）。
- 交叉链接：同仓库 `docs/race-closure.md` §3（外部参考声明，未接入其榜单或成绩）。模型预设与 Responses 传输由多模型 worker 负责，本适配器只消费/校验模型引用，不重复改模型 UI。

## 2. 范围覆盖对照（任务要求 → 实现位置）

| 要求范围 | 上游对应 | 适配器实现 | 状态 |
|---|---|---|---|
| 官方任务/环境初始化 | `data_model/tasks.py`、`environment/environment.py` | `protocol.ts`、`schema.ts`（含容器形态解包与逐条容错校验）、`env.ts`、`load.ts` | 协议层覆盖；仅 mock 环境可实例化 |
| 策略与工具协议映射 | `environment/toolkit.py`、`tool.py` | `env.ts`（ToolSignature/READ/WRITE）、`bridge.ts`（read/write/verify/transfer 能力映射） | 部分覆盖 |
| 用户模拟与共享状态 | `user/user_simulator_base.py`、`user_simulator.py` | `simulator.ts`（`UserSimulator` 接缝、显式 `simulatorModelId`、协议校验、确定性脚本用户兜底、LLM 用户接缝） | 部分覆盖：LLM 用户模拟器未接；模型继承前强制协议检查 |
| ServiceCat 对话和动作执行 | `orchestrator/orchestrator.py`、`agent/base/participant.py` | `servicecat.ts`（真实 `createApp` 隔离临时 dataDir + loopback HTTP）、`scenario.ts`、`integration.ts` | 覆盖（本地真实闭环）；生产 LLM 代理与云模型仍是边界 |
| 最终状态与动作校验 | `evaluator/evaluator_env.py`、`evaluator_action.py`、`evaluator_communicate.py` | `evaluator.ts`（DB / ENV_ASSERTION / ACTION / COMMUNICATE 子串） | DB、ENV、ACTION 确定性覆盖；COMMUNICATE 仅子串；NL 未接 |
| 轨迹/血缘留存 | `data_model/simulation.py`、`runner/` | `lineage.ts`（append-only JSONL，含轨迹、工具调用、奖励分解、环境哈希、commit、版本） | 覆盖 |
| 失败归因 | `evaluator/evaluator.py`、`simulation.py` | `attribution.ts`（DB/ENV/ACTION/COMMUNICATE/NL/提前终止 → 明确原因 + 证据） | 覆盖 |
| 失败转 ServiceCat 回归 | ServiceCat 侧集成 | `servicecat.ts`、`regression.ts`、`integration.ts`、`regression-export.ts`（真实 `/evaluations/collect` + `/quality/compare`，来源链接落档） | 覆盖；badcase 复核端点与 LLM 裁判未接 |
| Pass^k 与可复跑结果 | `metrics/benchmark.py`、`runner/pass3.py` | `metrics.ts`（官方式均值奖励 + 重复试验全通过 Pass^k） | 重复试验全通过口径已覆盖；跨语音条件 crossed Pass^3 未实现 |

完整机器可读矩阵：`docs/tau2-audit/results/gap-matrix.json`（covered 9 / partial 4 / missing 3 / total 16）。

## 3. 改动清单（全部为新增文件；未改动既有 tracked 文件）

> 未修改 `package.json`、`README*.md`、harness 文档、模型预设/UI、其它 worker 触碰的模块；未 reset/clean，未提交/推送。既有改动全部保留。
>
> 唯一对既有模块的引用是只读导入：`server/tau2/regression.ts` 从根目录 `routing.ts` 复用序列分隔符 `sequenceSeparator`，未改动该文件；`servicecat.ts` 调用生产 `server/app.ts` 的 `createApp`（只读使用，未改其实现）。其余全部为新增独立文件。

### 适配器源码 `server/tau2/`（绝对路径前缀 `/Users/frank/workplace/service_cat/`）

- `server/tau2/protocol.ts` — Task / Action / EvaluationCriteria / RewardType / Message / ToolCall / RewardInfo / SimulationRun / TerminationReason 类型镜像
- `server/tau2/schema.ts` — 任务 JSON 校验与默认值（`reward_basis` 默认 `[DB, COMMUNICATE]`），容器形态解包、逐条容错、指令归一化
- `server/tau2/env.ts` — 环境适配器契约 + 确定性 mock 环境（create_task/get_users/update_task_status/transfer + 用户通知工具），稳定 DB 哈希
- `server/tau2/registry.ts` — 领域注册表（mock 已接入；其余记录上游全量/ vendored 数量与 unresolved 状态）
- `server/tau2/load.ts` — 按注册表加载并校验各领域 vendored 任务集
- `server/tau2/simulator.ts` — 用户模拟器契约：显式 `simulatorModelRef`、chat/responses/unknown 协议判定、Responses-only 守卫、继承校验、脚本用户兜底、LLM 用户接缝
- `server/tau2/user.ts` — 兼容重导出（旧导入路径保持可用）
- `server/tau2/agent.ts` — 代理接缝 + 脚本代理
- `server/tau2/evaluator.ts` — DB/ENV_ASSERTION/ACTION/COMMUNICATE 子串评测；奖励按 reward_basis 累乘；提前终止记 0
- `server/tau2/metrics.ts` — 官方式均值奖励 + 全通过 Pass^k；errored 试验移出分母
- `server/tau2/lineage.ts` — 轨迹/血缘 JSONL 读写
- `server/tau2/attribution.ts` — 失败归因与主因
- `server/tau2/bridge.ts` — τ 轨迹 → ServiceCat session/message/intent/task/decision 投影（诊断用，非真实闭环入口）
- `server/tau2/mapping.ts` — τ mock 工具 → ServiceCat  seeded 规则/能力的适配器侧投影（非官方映射）
- `server/tau2/servicecat.ts` — 真实本地 ServiceCat 客户端：隔离工作区启动、登录、会话/消息/任务/决策读回、审批/回执、回归收集与重跑
- `server/tau2/scenario.ts` — 单任务真实会话轨迹：发消息、读回 intent/task/decision、驱动审批契约
- `server/tau2/integration.ts` — 集成编排：批量轨迹、失败路由入回归管线、重跑归集
- `server/tau2/regression.ts` — 失败用例锚定真实会话/消息，构造 ServiceCat 回归选择并落档重跑结果
- `server/tau2/gap.ts` — 能力差距矩阵
- `server/tau2/provenance.ts` — 上游 commit/版本/官方免责声明
- `server/tau2/paths.ts` — 数据与输出目录解析
- `server/tau2/leaderboard.ts` — 官方 core 榜单扫描/纳入/排除规则、overall 聚合、血缘与源文件哈希、显式 ID 提取
- `server/tau2/leaderboardMatrix.ts` — 榜单 JSON → ServiceCat 适配器投影（官方参考列与本地状态隔离）
- `server/tau2/leaderboardRoutes.ts` — 只读 `/api/tau2/leaderboard` 路由（不调模型、不落状态）

### 脚本 `scripts/tau2/`

- `scripts/tau2/load-tasks.ts` — 加载并 schema 校验全部 vendored 任务集，输出规范化任务索引（含上游全量/ vendored 数量）
- `scripts/tau2/run-deterministic.ts` — 本地确定性跑批（`--agent gold|stub --k N`），写血缘与结果；记录模拟器解析结果
- `scripts/tau2/run-servicecat.ts` — 启动隔离 ServiceCat 工作区，跑真实会话轨迹并把失败路由接入回归管线
- `scripts/tau2/audit-gap.ts` — 渲染差距矩阵 JSON
- `scripts/tau2/regression-export.ts` — 回读集成报告，校验回归来源链接并导出用例
- `scripts/tau2/build-leaderboard.ts` — 从 vendored 上游快照生成 `data/tau2/leaderboard-core.json`（可复跑，含 commit 与逐文件哈希）

### 测试 `tests/tau2/`（node:test）

- `protocol.test.ts`、`env.test.ts`、`evaluator.test.ts`、`metrics.test.ts`、`bridge.test.ts`、`deterministic-run.test.ts`、`servicecat.test.ts`、`servicecat-persist.test.ts`、`simulator.test.ts`、`leaderboard.test.ts`、`leaderboard-matrix.test.ts`

### 数据与结果 `data/tau2/`、`docs/tau2-audit/results/`

- `data/tau2/upstream-manifest.json`（来源、commit、逐文件 sha256、各领域实测数量）
- `data/tau2/benchmarks/*.json`、`data/tau2/domains/<domain>/tasks.json[|tasks_small.json]`、`data/tau2/domains/mock/*`
- 结果：`task-index.json`、`gap-matrix.json`、`results-gold-k3.json`、`results-stub-k3.json`、`lineage-*.jsonl`、`servicecat-integration.json`、`regression-cases.json`

## 4. 真实命令与通过/失败数字

在项目根目录 `/Users/frank/workplace/service_cat` 执行。

### 4.1 任务加载与 schema 校验

```sh
npx tsx scripts/tau2/load-tasks.ts
```

结果：vendored 共 **491** 条任务记录全部通过 schema 校验（mock 10 / airline 50 / retail 114 / telecom 20 / banking 97 / intake 200），0 条校验失败。telecom 全量 2285 条仅记录数量、未 vendored。任务索引写入 `results/task-index.json`。

### 4.2 单元/协议/评测/度量/桥接/模拟器/真实闭环测试

```sh
npx tsx --test tests/tau2/*.test.ts
```

| 指标 | 数字 |
|---|---:|
| 测试用例 | 71 |
| 通过 | 71 |
| 失败 | 0 |
| 跳过/取消 | 0 |

> 含 τ² 核心榜单矩阵契约（`leaderboard.test.ts` 12，含缺失/损坏 submission 与空主矩阵硬失败回归）、投影（`leaderboard-matrix.test.ts` 6）、绑定路由（`leaderboard-bindings.test.ts` 4）与真实工作区持久化再 boot 测试（`servicecat-persist.test.ts` 1）；官方榜单参考分与隔离口径见 `docs/tau2-audit/leaderboard.md`。

类型检查：`npx tsc --noEmit` 中 `server/tau2`、`scripts/tau2`、`tests/tau2` 无报错；仓库内既有的 `tests/particle-fields.spec.ts` 类型告警与本次改动无关，未改动。

### 4.3 确定性 τ mock 跑批（本地模拟环境 + 模拟用户，无模型/云端凭据）

```sh
npx tsx scripts/tau2/run-deterministic.ts --agent gold --k 3
npx tsx scripts/tau2/run-deterministic.ts --agent stub --k 3
```

| 跑批 | 任务 | 试验 | 已评分 | 均值奖励（官方式平均） | Pass^3（全通过） |
|---|---:|---:|---:|---:|---:|
| gold（oracle 回放参考动作，仅用于验证评测器能给满分轨迹） | 10 | 30 | 30 | 0.70 | 0.70 |
| stub（无工具调用的最小代理，走失败路径） | 10 | 30 | 30 | 0.10 | 0.10 |

说明：
- `gold` 不是真实代理分数，仅验证“正确轨迹可以被评测判对”。
- 模拟器解析在结果 JSON 的 `simulator` 字段：本地无模型/无 key，解析为 `scripted / no-model`。
- 本目录的均值奖励与 Pass^k 都是**适配器本地指标**，不是官方 leaderboard 分数。

### 4.4 真实本地 ServiceCat 闭环（隔离工作区，无云模型）

```sh
npx tsx scripts/tau2/run-servicecat.ts
npx tsx scripts/tau2/regression-export.ts
```

| 指标 | 数字 |
|---|---:|
| 真实会话轨迹 | 10 |
| 重跑通过（actual = 目标路由） | 8 |
| 重跑失败（入回归） | 2 |
| 已登记回归用例 | 2 |
| 来源链接校验通过 | 2 |
| 已重跑（`/quality/compare`） | 2 |

闭环证据（来自 `servicecat-integration.json`，均为 live State 读回，非内存投影）：
- 每个轨迹含真实 `sessionId`（`SC-…`）与真实用户消息 UUID；intent 类型/状态/规则/能力、任务能力/状态/审批标记/入参、决策记录逐条落档。
- 写动作（`order.cancel`）进入 `waiting_approval`，经真实 `approve` 契约后由 `system` 完成：决策日志含 `approve`（actor=admin，outcome=approved）与 `complete`（actor=system，含 before/after 快照、回执哈希、priorDecisionId）。
- 失败路由锚定真实会话/消息，POST 到真实 `/evaluations/collect`，再经 `/quality/compare` 重跑；回写 `evaluationId`、`actual`、`passed` 与来源链接（session + message）。

### 4.5 用户模拟器协议契约（本地锁定）

`simulator.ts` 固化的规则，由 `simulator.test.ts` 契约测试锁定：

- 未配置模型或无 API key → 确定性脚本用户（`no-model` / `no-key`）。
- 显式 chat-compatible 模拟器模型 → 启用 `LlmUserSimulator` 接缝（本地不接云，调用即显式报错，不静默兜底）。
- 仅在协议校验通过后才允许继承 agent 模型；Responses-only 模型（`o3`、`o4-mini`、`o4-mini-deep-research`）继承到 chat/completions 被拒绝（`responses-only-inherited`），需显式 chat 覆盖。
- 显式配置 Responses-only 模型同样拒绝（`responses-only-explicit`）；未知协议不猜测，拒绝为 `unknown-protocol`。

### 4.6 可复跑与确定性证据

- τ mock 跑批：固定时钟、固定 seed、确定性脚本用户/代理；两次 `gold` 跑批结果 JSON **逐字节一致**（`diff` 为空）。
- 血缘 JSONL 写出后再读回，记录数一致（30/30），轨迹、工具调用、奖励分解、环境哈希、上游 commit、适配器版本均可追溯到单条试验。
- ServiceCat 闭环轨迹含随机会话/消息 UUID，因此两次集成运行的 JSON 不以字节一致为判据；一致性由真实 State 读回与回归重跑结果保证。

## 5. 评测口径对齐说明（与上游一致的部分）

- 奖励是 `reward_basis` 各组件奖励的**累乘**；`agent_stop`/`user_stop` 之外的提前终止一律记 0。
- DB 校验：在全新 gold 环境回放 `evaluation_criteria.actions` 得到目标端态；预测环境回放完整轨迹；比较 agent 与 user DB 哈希。任意可得到等价端态的路径都算 DB 通过，不要求复刻参考路径。
- ACTION 匹配：`compare_args` 为 null 时比对全部参数；空列表时只比对工具名；子集按 `compare_args` 相等。
- COMMUNICATE：当前仅实现子串评分（上游 `--communicate-scorer substring` 模式），归一化做小写、去逗号、折叠空白。
- Pass^k：重复试验的**全通过合取**——一个任务只有在其前 k 条已评分试验全部达到奖励严格等于 1.0 时才算通过；这与上游 `pass3.py` 的 `all(condition == 1.0)` 全通过语义一致，**不是**独立抽样的 pass@k（至少一次通过）。errored 试验移出分母。
- 环境哈希为适配器本地 sha256（规范 JSON，键排序），**不**与上游 Pydantic 哈希可比。

## 6. 尚未实现的官方联调边界

以下为明确缺失/未接线的边界，不能由本适配器替代：

1. **真实领域环境**：airline/retail/telecom/banking_knowledge/intake 的 Python DB、策略、工具与检索管线均未接入；当前只有 mock 可实例化。任务集仅做 schema 校验，不代表环境可运行。
2. **LLM 用户模拟器**：读取 persona/instructions、可发起用户工具调用的上游 `user_simulator` 未接；接缝与协议校验已就位，本地运行回退脚本用户。
3. **语义 COMMUNICATE judge**：默认的语义 LLM 裁判（同义/跨语言判意）未接，仅子串模式。
4. **NL 断言 judge**：`nl_assertions` 由 LLM 判定，当前标记为 unjudged，不计入奖励累乘，不伪造结果。
5. **真实代理**：生产 ServiceCat 代理与外部 LLM 代理均未接入代理接缝；`gold` 为 oracle 回放、`stub` 为空操作，均非被测策略。
6. **全双工语音**：未实现音频 tick、打断、ASR/TTS、实时代理与声音 persona；当前仅半双工文本。
7. **跨语音条件 crossed Pass^3**：`runner/pass3.py` 的 R/C/S 三条件 Pass^3 聚合未实现；当前只有重复试验全通过 Pass^k 与均值奖励。
8. **badcase 复核端点**：`/review` 问题案例收录/复核未接入；回归用例进入的是 evaluations 回归套件。
9. **榜单提交与私有轨迹校验**：未上传轨迹、未生成 `benchmark-submission.json`、未做私有轨迹验证、未开 PR；无任何官方云端调用与计费模型调用。
10. **云端凭据**：未使用 OPENAI/ANTHROPIC/GEMINI/XAI/ELEVENLABS 等任何 key；`.env` 未配置。

## 7. 复跑步骤

```sh
cd /Users/frank/workplace/service_cat
npx tsx scripts/tau2/load-tasks.ts
npx tsx scripts/tau2/audit-gap.ts
npx tsx scripts/tau2/run-deterministic.ts --agent gold --k 3
npx tsx scripts/tau2/run-deterministic.ts --agent stub --k 3
npx tsx scripts/tau2/run-servicecat.ts
npx tsx scripts/tau2/regression-export.ts
npx tsx --test tests/tau2/*.test.ts
```

输出全部落在 `docs/tau2-audit/results/`；bundled 快照与哈希在 `data/tau2/`。
