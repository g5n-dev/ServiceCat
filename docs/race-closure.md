# 同任务多模型竞跑闭环（Race Closure）

## 1. 范围与结论

本次在 ServiceCat 现有评测链上补齐「同一任务、多接入点并行竞跑 → 密封 transcript → 机读评分排序 → 回归/CI 确定性门禁」闭环。

![实时竞跑、失败隔离、transcript 与回归重跑](screenshots/harness-round10/race-live-contract.png)

- 所有离线路径使用本地假 provider/传输夹具；**未做任何真实云模型质量榜单**，夹具回复不代表真实模型水平。
- 竞跑引擎只调用注入的 `Generate` 传输，**不创建会话、不派发业务任务、不写订单台账**；回放只重放密封记录。
- 最终主线已统一更新 `package.json`、三语 README、harness 文档和最终媒体；竞跑实现未修改粒子算法。媒体由 `npm run capture:media` 基于同一 `dist` 构建采集并转换 GIF。

## 2. 现有链路实证与能力差距

| 环节 | 改动前现状（实证位置） | 缺口 |
| --- | --- | --- |
| 配置 UI | `web/Models.tsx` 维护 OpenAI 兼容 / Ollama / Anthropic / Vertex Gemini 原生 / DashScope 语音模型，CRUD 走 `/api/models` | 改动前无同任务多选对比入口 |
| 运行时选择 | `server/runtime.ts` 按 `agent.modelId` 或当前 active 选**单个** chat 模型；`server/gateway.ts#resolve` 解析连接 | 无并行多模型编排 |
| 路由 | 单模型单轮；`server/model-transport.ts` 按 provider 分发 chat/asr/tts | 无 head-to-head 竞跑，无跨 provider 结果归集 |
| 失败隔离 | 单模型失败在本轮被捕获，本地规则兜底并发出 `model.failed` | 失败结果未独立结构化，兄弟结果与错误证据未在同一证据模型内隔离呈现 |
| 审计 | 网关发出 `model.started/completed/failed/tested/asr/tts` 事件，含 `modelId/provider/model` | 不可变裁决血缘未关联实际模型维度；无竞跑 transcript/scorecard 落档 |
| 回归 / CI | `server/formalEvaluation.ts` 评测路由序列；`server/config.ts` 版本门禁；`scripts/bench-*.ts` 本地微基准 | 无模型输出质量的确定性离线门禁、无密封回放契约、无退出码语义 |

### 血缘与模型维度（含评审缺口处理）

现有 `model.completed` 事件携带 `provider/model`，但业务决策日志（`server/decisionLog.ts`）记录的是**业务动作裁决**（放行 / 转人工 / 撤销等），刻意不内嵌模型选择——模型身份由配置派生，进入决策行会把「配置快照」与「业务动作」两类审计混在一起。

本次在竞跑血缘中补齐模型维度：每个 `outcome.lineage` 固定包含 `reportId / outcomeId / modelId / provider / model / inputHash / caseKey`，并由 `race.outcome.ok`、`race.outcome.error` 事件同步落审计（`server/raceRoutes.ts`）。回放事件 `race.replayed` 保留原血缘，不产生新的模型调用血缘。

## 3. 外部参考（仅借鉴适用能力，不照抄）

- 仓库：<https://github.com/agentclash/agentclash>
- 记录提交：`557d722c936101f144c391dadf52a7ee692ea2b3`（2026-12-25T07:04:21Z）
- 借鉴的概念：
  - 同一任务跨 provider 并行对比；
  - scorecard 维度按来源区分（validator / cost / latency），带权重、门禁阈值与优劣方向；
  - transcript 事件可密封回放；
  - CI 对比门禁退出码词表：`0 通过 · 1 失败 · 2 警告 · 3 证据不足`。
- **未借鉴 / 未声称**：未接入其官方榜单或成绩，未复制其 CLI 实现，未声明兼容其评分；本闭环所有得分、排序、阈值均为 ServiceCat 本地自算。

### 上游接入面核实结论（源码为准，不宣称官方 τ²）

- 该提交**没有** Sierra τ²-bench 接入或固定 agent 模型清单；`customer-support-policy.yaml:4` 仅自称 “tau-style”，不能等同于官方 τ²。
- 客服包 judge 模型（`runtime/challengepack/catalog/customer-support-policy.yaml`）：
  - `claude-sonnet-4-6`：`:48`，`policy_compliance` rubric judge；
  - `claude-haiku-4-5-20251001`：`:63`、`:73`，`no_pii_leak` / `de_escalation` judge；退款恢复示例 `examples/challenge-packs/multi-turn-refund-recovery.yaml:38` 同款。
  - 这两个 Claude 仍走现有 Anthropic `/messages` 传输，在模型接入里作为普通 Anthropic 配置，不单独建预设目录。
- 用户模拟器契约（`docs/challenge-packs/user-simulator.md`）：`gpt-4o-mini` 可作 LLM simulator 覆盖模型（`:64`）；`o3`、`o4-mini`、`o4-mini-deep-research` 为仅 `/v1/responses` 模型（`:53`），模拟器客户端走 `/v1/chat/completions`，不能继承。
- 模拟器侧的协议守卫保留在 `server/tau2/simulator.ts`：Responses-only 或未知协议的模型在解析为模拟器时被拒绝并回落到确定性脚本用户；本闭环不新增 Responses 运行传输。

### 不纳入本次范围的上游模型

上游的公共 judge 白名单（`gpt-5-mini / claude-haiku-4-5 / gemini-2.5-flash`）、try-cli 演示字符串（`gpt-5-codex`、`kimi-k2`、`qwen3-coder`、deepseek 等）以及 xAI / OpenRouter / Mistral / 通用 custom 等泛平台端点，**均不作为 ServiceCat 模型预设或接入项**。当前客服主榜范围内的 Gemini 3 Flash/Pro 是明确例外：使用 Vertex 原生 `generateContent` / SSE，而不是 Gemini Developer API 或 OpenAI 兼容伪装。其他未实现协议不靠模型名猜传输，也不发布任何连通性或质量分数。


## 4. 数据契约

### 竞跑报告（`RaceReport`）

```json
{
  "reportId": "uuid",
  "createdAt": 1735...,
  "caseKey": "refund-status",
  "inputText": "查一下订单 SC20260519 的退款进度",
  "inputHash": "sha256(系统提示+用户输入+期望)",
  "expected": { "keywords": ["订单", "退款"], "route": "order.query" },
  "models": [{ "modelId": "fixture-good-a", "provider": "openai", "model": "good-a" }],
  "outcomes": [{
    "outcomeId": "uuid",
    "modelId": "fixture-good-a",
    "provider": "openai",
    "model": "good-a",
    "status": "ok | error | timeout | abort",
    "text": "……",
    "error": "……",
    "durationMs": 12,
    "tokens": { "input": 12, "output": 18, "total": 30 },
    "transcript": [{ "role": "user", "content": "……" }],
    "scores": { "contract": 1, "completeness": 1, "cost": 0.86, "latency": 1 },
    "lineage": { "reportId": "uuid", "outcomeId": "uuid", "modelId": "…", "provider": "…", "model": "…", "inputHash": "…", "caseKey": "…" }
  }],
  "ranking": [{ "modelId": "…", "score": 0.92, "passed": true, "dimensionScores": { "contract": 1, "completeness": 1, "cost": 0.86, "latency": 1 }, "durationMs": 12 }],
  "gate": { "code": "pass | fail | warn | insufficient", "reason": "…", "counts": { "ok": 2, "error": 1, "timeout": 0, "abort": 0 }, "gateDimensions": ["contract"] },
  "sealed": true,
  "transport": "live | fixture | sealed",
  "replayOf": "直接前驱报告 ID（仅回放）",
  "originReportId": "最初原始报告 ID（嵌套回放保持）",
  "live": false,
  "schemaVersion": 1
}
```

### 评分与排序（机读，非人工偏好列表）

- `contract`（validator，越高越好，门禁维度）：命中关键词比例；
- `completeness`（validator，越高越好）：非空且长度达标；
- `cost`（越低越好，按成功样本最优值归一）；
- `latency`（越低越好，按成功样本最优值归一）。
- 失败/超时样本的 validator 维度记 0，成本/延迟不计入平均；排序键固定为：门禁通过 → 总分 → 延迟 → `modelId` 字典序，结果可复现。

### HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/race/run` | 同任务竞跑；`mode: 'offline' \| 'live'`（默认离线）；可指定 `modelIds / expected.keywords / system`；报告 `live` 标记原始是否触达供应商 |
| GET | `/api/race/reports` | 最近持久化报告，上限 100；损坏/不支持版本的行显式 500 并返回原因和 ID，不静默隐藏 |
| GET | `/api/race/reports/:id` | 读取密封报告并校验版本与 SHA-256 |
| GET | `/api/race/reports/:id/links` | 查询 original→badcase/evaluation→rerun 双向关联 |
| POST | `/api/race/replay/:id` | 仅回放密封 transcript，不调用传输、不写业务；生成新 reportId，保留 replayOf/originReportId |
| POST | `/api/race/reports/:id/outcomes/:outcomeId/regression` | 失败/未达标 outcome 提升为回归：按来源血缘落 badcase + 正式用例，同一模型经原传输实际重跑，返回 `link`；重复提升不重复收录 |
| POST | `/api/race/gate` | 离线数据集 × 夹具 provider 的确定性门禁汇总 |

### 持久化与完整性边界

- **竞跑报告**：`server/raceStore.ts` 使用每个工作区自己的 `dataDir/race.sqlite`，按 `schemaVersion=1`、报告正文 SHA-256、回放/重跑指针保存；原始、回放和 fresh rerun 均可跨真实 close/reopen 读取。损坏 JSON、哈希不符、不支持版本会拒绝读取，历史列表同样显式报错而非静默过滤。
- **回放隔离**：每次回放生成新 `reportId`；`replayOf` 指直接前驱，`originReportId` 指最初原件，outcome lineage 仍指向原始轨迹。回放自身 `live=false`，不触达供应商，也不覆盖原报告。
- **回归血缘**：badcase 与正式用例经既有 `commitConfig` 事务写入 `studio.sqlite`；`race_regressions` 关联 originReportId/outcomeId、badcase/evaluation 和 rerunReportId。fresh rerun 独立持久化并保留 `rerunOf`；重复提升复用 badcase/evaluation，链接指向最新重跑，历史重跑仍在报告中可审计。
- 回放不执行真实业务写：测试断言竞跑与回放后 `sessions / tasks` 数量均为 0。

## 5. 离线夹具与外部联调边界

- 夹具传输：`server/raceFixtures.ts`，按 `modelId` 匹配脚本（成功回复 / 上游错误 / 超时 / 空脚本 400）；无网络、无密钥、无随机数。
- 默认离线模式不触达任何供应商；`mode: 'live'` 才复用现有 `gateway.generate → model-transport`，按既有配置与密钥解析；未新增 SDK、未新增直连供应商代码。
- DashScope 沿用现有边界：竞跑 chat 不接入 DashScope（其在现有链路中仅承担 ASR/TTS）。
- 回放不执行真实业务写：测试断言竞跑与回放后 `sessions / tasks` 数量均为 0。
- 联调边界：接入真实供应商时，在 `/run` 传 `mode: 'live'`；本闭环不提供云侧质量结论，未使用任何真实凭据，不发布连通性、延迟或质量分数。
- 现有 chat 传输覆盖 OpenAI 兼容 chat、Ollama、Anthropic Messages 和 Vertex Gemini 原生；DashScope 仍仅承担 ASR/TTS。OpenAI Responses 等未实现协议不由现有 chat 传输承接，也不在模型接入中暴露为可用端点。

## 6. 验证证据与命令

### 定向测试

```bash
npx tsx --test tests/race.test.ts tests/race-persistence.test.ts tests/vertex-transport.test.ts
```

第 11～13 轮定向结果：**20/20 通过**（race 9、persistence 3、Vertex 8）。覆盖：

1. **失败隔离与机读排序**：成功 / 上游错误 / 超时 / 取消隔离，名次由维度分、总分和确定性排序产生；
2. **密封回放**：回放前后传输调用次数不变，新 reportId 不覆盖原件，嵌套回放保留 originReportId，live=false；
3. **版本化持久化**：原始/回放/rerun 跨两次 close/reopen 恢复，badcase/evaluation/rerun 链接不丢；
4. **损坏反例**：坏 JSON、哈希失配、不支持版本在 get/list 均拒绝，列表返回原因和 reportId；
5. **Vertex 原生**：非流/SSE 路径与请求体、usage、图片双门控、异常 finishReason、错误和模型 ID 前缀；
6. **实时分发与 CLI**：OpenAI/Anthropic/Ollama/Vertex 经现有网关，离线门禁退出码与凭据扫描；
7. **评分不变量**：NaN/Infinity token、负时长、无成功结果与全达标门禁。

### Playwright 端到端

```bash
npx playwright test tests/race.spec.ts
```

结果：**3 个用例全部通过**。覆盖：UI→`/race/run`→网关→本地 mock 供应商的实时竞跑、失败隔离、transcript 展开、密封回放零新增调用、失败提升为回归并跳转回归视图、离线零 mock 调用、窄屏与英文双语、无 pageerror。

### 全量回归

```bash
npx tsx --test tests/*.test.ts tests/tau2/*.test.ts
npx playwright test
```

第 13 轮最终结果：Node **1,747 项 / 1,733 通过 / 14 跳过 / 0 失败**；完整 Playwright **714 项 / 707 通过 / 7 跳过 / 0 失败**，41.2 分钟且未触发重试。曾偶发的 `discovery-assets` mock timer/undici 清理问题已在 `finally` 中显式恢复计时器并纳入最终全量验证，不再以“与竞跑无关”豁免失败。

### 门禁脚本退出码（实测）

| 场景 | 退出码 | 说明 |
| --- | --- | --- |
| `--scenario good` | 0 | 2 个夹具模型 × 3 用例，契约达标 |
| `--scenario flaky` | 1 | 存在上游错误 / 超时 / 契约不达标样本 |
| `--scenario empty` | 3 | 无成功结果，证据不足 |

```bash
npx tsx scripts/race-gate.ts --scenario good --artifact-dir artifacts/race-gate
```

### CI

`.github/workflows/race-gate.yml` 只执行上述离线脚本与 `tests/race.test.ts`，不声明任何 cloud secret，不发起模型网络调用。

## 7. 文件清单与最小共享集成

### 新增文件

- `server/race.ts`：竞跑引擎、评分维度、排序、门禁汇总、密封回放；
- `server/raceFixtures.ts`：确定性夹具传输与离线数据集；
- `server/raceRoutes.ts`：竞跑 / 回放 / 门禁 / 回归提升路由与审计事件；
- `server/raceStore.ts`：工作区级 SQLite 持久化、schemaVersion/SHA-256 校验、回放与回归关联；
- `server/model-transport.ts`：新增 Vertex 原生 generateContent/SSE，既有协议分支保持；
- `scripts/race-gate.ts`：离线确定性 CI 门禁 CLI（退出码 0/1/3）；
- `web/RaceHub.tsx`、`web/race.css`、`web/locales/race.ts`：多模型竞跑面板（离线/实时、模型选择、排名卡片、transcript、回放、回归提升、门禁表、中英双语）；
- `tests/race.test.ts`：引擎、隔离、回放、血缘、路由、实时分发、回归持久化、CLI 退出码；
- `tests/race-persistence.test.ts`：原始/回放/rerun 跨重开、损坏/版本反例、链接完整性；
- `tests/vertex-transport.test.ts`：原生请求、SSE、异常完成、图片与错误反例；
- `tests/race.spec.ts`：Playwright 端到端（实时竞跑、隔离、回放、回归、离线、窄屏、英文）；
- `.github/workflows/race-gate.yml`：离线 CI 门禁；
- `docs/race-closure.md`：本文档。

### 必要共享集成（最小改动）

- `server/app.ts`：导入并挂载 `/race` 路由（3 行）；
- `web/main.tsx`：懒加载 `RaceHub`，在 `evaluations` 页面 `sub=race` 分支渲染；
- `web/workspaceMenu.ts`：评测分组增加「多模型竞跑」入口。

### 最终主线追加集成

`package.json` 增加可复跑的 `capture:media`，三语 README 与 harness 文档同步竞跑、τ² 矩阵和粒子入口。`tests/race.test.ts` 最终 9/9，包含 NaN/Infinity token 与负时长反例；竞跑浏览器 3/3。既有模型配置、业务裁决日志与语音链路保持原有边界。
