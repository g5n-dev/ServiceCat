# Harness / Ontology / UI 十轮优化记录

本文是本轮工程迭代的可复核记录，不把阅读、讨论或重复运行同一测试计为迭代。每轮必须同时检查 Harness/DSL、Ontology 决策链、数据质量与血缘、权限/审批/写回/审计和 UI 数据呈现；没有代码变化的维度只记录审查结论，不虚构改动。

## 验收基准

- 主实现：ServiceCat 当前工作树，保留全部在途修改。
- UI 对照：HubDesk `origin/main@39236e977670525bd7c8259026727044296dce5e`，仅读取远端对象。
- 共同链路：客户原话 → 意图/DSL 规划 → 对象与能力绑定 → 沙箱或待审批任务 → 运行时复核 → 审批 → 写回 → 回执/人工核销 → 审计与回放。
- 安全边界：批量展开不伪造客户原话；配置或证据变化后必须重新审批；测试不得通过降低生产校验来变绿。

## 第 1 轮：批量指代的对象与操作一致性

**问题**：共享指代可把混合退款/取消静默归为退款；同单已有在途申请时还能生成竞争写。状态追问和失效假设也可能进入候选集。

**实际改动**：

- `server/batchReference.ts`：混合操作返回 `ambiguous-operation`；排除状态追问和失效假设；新增在途写检测。
- `server/intent.ts`：批量展开前逐单阻断在途竞争写。
- `tests/intent-batch-reference.test.ts`：新增解析、候选、HTTP 规划与合法查询指代用例。
- `scripts/verify-intent-flow.sh`：纳入批量指代测试。

**验证**：`node --import tsx --test tests/intent-batch-reference.test.ts` 最终 4/4 通过；`npm run typecheck` 在补齐测试夹具必填 `risk` 后通过。首次测试误假设响应必有 `reply`，改为检查持久化的 `missing` 意图与原因，没有放宽生产逻辑。

**审查与风险**：已完成查询可以作为指代来源，但不能产生竞争写。后续实证发现批量展开的原话/末端复核仍存在血缘断点，交给第 5 轮，不把“生成审批卡片”视作完成。

## 第 2 轮：撤回范围的自然口语判据

**问题**：`isScopedStandaloneCommand` 依赖前置标点，无法识别无标点、“其他都别动”等表达；对应测试未进入统一脚本。

**实际改动**：

- `server/mixedWithdrawal.ts`：统一支持“其他/其余 + 的/都/先 + 不要动/别动”，保留疑问和后续追加决策的排除。
- `tests/intent-withdrawal-criterion.test.ts`：补正反例及无标点真实 HTTP 零投递。
- `scripts/verify-intent-flow.sh`：补入该测试文件。

**验证**：撤回判据与批量安全合计 8/8 通过，类型检查通过。人工异议场景仍返回 409，未投递外部写。

**审查与风险**：Ontology 对象不变，关闭动作仍绑定原申请；UI 无需新增状态。本轮回撤的是待审批意图，不是已写回订单。

## 第 3 轮：DSL 空模型/转人工节点契约

**问题**：空 `model` / `handoff` 节点通过校验，空字符串却在运行时被当作显式模型或转接配置。

**实际改动**：

- `flowRules.ts`：把 `model`、`handoff` 纳入非空参数校验。
- `server/intent.ts`：旧数据中的空白值编译为 `undefined`，静态回复不进入模型或转接路径。
- `tests/intent-dsl-contract.test.ts`：保存校验与旧数据编译双向锁定，并接入门禁。

**验证**：DSL、流程、批量、撤回定向回归 14/14 通过，类型检查通过。批判复审确认合法非空模型/转人工未受影响。

**审查与风险**：仅修正节点存在性契约，尚未把模型供应商治理等同于 Harness；模型能力边界另轮验证。

## 第 4 轮：DSL 条件与订单实体规范化

**问题**：实体单号已大写归一，`orderId=` 条件却精确比较原字符串，同一订单可能因大小写走不同分支。

**实际改动**：

- `flowRules.ts`：`orderId` 两侧使用 `NFKC + trim + uppercase`；其他字段比较语义不变。
- `tests/intent-dsl-contract.test.ts`：锁定小写条件的预览/实跑同分支和审批属性。

**验证**：最终契约测试 2/2、类型检查通过；批判者另跑相关回归 18/18。测试曾误把种子 DSL 的 yes 审批分支写成 `order.cancel`，已修正为 `order.query + approval=true`，生产分支未为测试改动。

**审查与风险**：批判复审通过。地址、文本、意图和风险比较未扩大归一化范围。

## 第 5 轮：批量展开原话血缘与真实审批写回

**问题**：批量展开把合成子句写入任务 `input.text`，但客户消息只有“那两笔都取消”。审批后 `inspectPlan` 对原话、单号、兄弟竞争的判定不一致，可能留下待办却无法写回。

**实际改动**：

- `routing.ts`：新增 `Intent.batchExpansion`，分别记录批次、真实来源消息、原话、内部解析子句、单号和操作。
- `server/intent.ts`：计划仍用内部子句路由，但持久化输入恢复客户真实原话。
- `server/tasks.ts`：任务输入分开保存 `text` 与 `batchGroupId/resolvedClause`。
- `server/taskPlan.ts`：校验批量来源消息、原话、解析子句、单号和操作；同批同业务不再误判竞争。曾增加的通用“不同业务在途写阻断”在第 9 轮被既有回归证明过度拦截，已按领域语义纠正。
- `tests/intent-batch-reference.test.ts`：新增真实审批写回及证据篡改拒绝。

**验证**：`node --import tsx --test tests/intent-batch-reference.test.ts tests/intent-receipt-ownership.test.ts tests/intent-withdrawal-commands.test.ts` 共 18/18 通过；类型检查通过。实测取消单 `SC20260518` 经审批后写回“已取消”；篡改 `resolvedClause` 后任务失败且订单仍“未发货”。

**审查与风险**：批量写仍逐笔审批；订单 `SC20260519` 已发货时即使审批也由业务规则拒绝。批判者本轮通过，另跑批量 5/5、定向回归 125/125 和类型检查；剩余建议是补更多篡改向量及回放存活断言，不把建议写成已完成。

## 第 6 轮：不可变决策台账与跨重启血缘

**问题**：审批、回执和人工核销只更新可变任务及可裁剪事件，无法独立证明“谁在什么输入和配置版本上作了什么裁决”。

**实际改动**：

- `execution.ts`、`server/decisionLog.ts`：定义 `TaskDecision`，记录任务/会话/意图/trace、操作者、动作与结论、输入哈希和有界快照、订单变更前快照、配置指纹、策略/提示词版本、知识版本引用及前序决策。
- `server/store.ts`：新增 `task_decisions` 表与任务/trace 索引；决策与任务、回执、事件同事务写入，失败回滚；UPDATE/DELETE 触发器保证不可变，事件留存不清理台账。
- `server/tasks.ts`：审批、取消、暂停、恢复、重试、回执登记、接受/驳回和人工核销接入实际事务边界。
- `server/app.ts`：新增 `GET /api/tasks/:id/decisions`，沿用现有员工权限投影，客户不能读取。
- `tests/decision-ledger.test.ts`：覆盖审批、重启、事件裁剪、SQL 不可变约束、回执→接受链和权限。
- `docs/design.md`、`docs/human-review.md`：同步存储、血缘、权限和操作契约。

**验证与失败修复**：首次回归发现错误读取不存在的 `State.intents` 导致审批/回执失败；改为从任务所属会话绑定意图后，决策与既有回执事务合计 8/8 通过。随后修正测试重启方法、不可变测试列名和可选/未知类型；最终 `npm run typecheck` 通过，新增决策测试 2/2 通过。上述失败是开发过程记录，不计入最终通过数。

**审查与风险**：批判者第 6 轮复审通过，实测决策/回执 8/8、定向 39/39 和类型检查；不可变台账证明系统内裁决，不替代外部 ERP/支付流水，也不提供远端状态自动同步。UI 消费和审批 diff 在后续轮次完成前，本 API 是已可用后端能力，不宣称页面已展示。

## 第 7 轮：模型可替换边界与图片数据主权

**问题**：模型可替换已具备协议适配，但图片附件不看模型能力声明，文本模型也可能收到图片；若只在 UI 加“零留存”文案会构成假治理。

**实际改动**：

- `models.ts`、`server/gateway.ts`：增加可选 `vision` 契约，schema 接受并在编辑缺省时保留旧值。
- `server/runtime.ts`、`server/model-transport.ts`：运行时和传输末道均要求 `vision === true` 才携带图片，旧配置默认文本-only。
- `web/Models.tsx`、`web/modelPresets.ts`、`web/models.css`、`web/locales/admin.ts`：同步 HubDesk 的模型分组/预设交互，保留 ServiceCat 提供商和品牌；新增对话模型图片开关，预设不默认开启，非对话模型不显示。
- `tests/model-data-governance.test.ts`、`tests/gateway.test.ts`、`tests/servicecat-model-presets.spec.ts`：请求体和 UI 双侧验证。
- `docs/models.md`：明确图片能力、操作步骤、ZDR/训练/区域/缓存/Beta 的外部合同边界。

**验证**：模型治理 3/3；模型 UI 相关 6 passed / 1 skipped（真实 Ollama 环境项）；此前模型目录与导航组合 15 passed / 1 skipped。类型检查通过。既有图片传输夹具显式声明 `vision: true`，原传输断言未放宽。

**审查与风险**：模型安全只读复核通过，另跑治理 3/3、gateway 11/11（含 2 个既有跳过）及相关 36/36；最终统一类型检查以第 10 轮为准。`vision` 是管理员声明而非自动探测；快速接入默认文本-only。区域白名单、ZDR、供应商缓存和条款仍需部署/合同核验，未宣称代码已解决。

## 第 8 轮：审批 409 的原位恢复与版本对齐

**问题**：后端已经返回 `errorCode/currentVersion`，但客户端只保存冲突标记，不读当前版本；审核人只能关闭重开，且没有机器字段契约测试。

**实际改动**：

- `web/ui.tsx`：`ApiError` 完整携带可空 `currentVersion`。
- `web/Operations.tsx`：撤回类 409 重绑版本，并在实时任务状态到达该版本后同步当前问题、人工异议和前后原话；重新核对后可原位再次提交，未知 409 不自动解除保护。
- `tests/intent-queued-withdrawal.test.ts`：锁定 `withdrawal_stale` 和 `withdrawal_human_pending` 的错误码、当前版本及零投递。
- `tests/intent-withdrawal-choice.spec.ts`：真实浏览器持有旧请求，第一次 409，第二次必须携带最新版本并成功。
- `docs/human-review.md`：同步异常恢复步骤与验收入口。

**验证与失败修复**：接口测试最初误把真实文案“确认状态已变化”写成“版本已变化”，修正断言后 14/14 通过；`npm run typecheck && npm run build` 通过；新增 Playwright 1/1 通过。构建只有第三方 React Compiler 指令提示，无构建失败。

**审查与风险**：批判者首次暂不通过：并发开发中的三个类型错误及既有跨业务回归需修复；第 9 轮已完成并获通过。本轮回撤版本恢复已覆盖；其他业务 409 仍保持保守关闭/复核策略。全量审批浏览器组合留待第 10 轮。

## 第 9 轮：执行结果入链、裁决 UI 与批判者回归修复

**问题**：第 6 轮只记录审批/回执，执行结果未入不可变链；审批 API 没有 UI；批判者复跑发现第 5 轮通用跨业务竞争阻断误伤合法独立审批。

**实际改动**：

- `execution.ts`、`server/decisionLog.ts`、`server/tasks.ts`：增加 `complete/fail/uncertain`，记录系统操作者、执行后订单快照、结果哈希/有界结果快照及前序 ID；规划拒绝也记录 `plan_rejected`。
- 规划失败原先只改内存且未提交；现在失败状态、事件与决策行同事务落库，避免重启恢复已拒绝任务。
- `server/store.ts`：决策查询增加 `tenantId` 断言，保留路由员工权限。
- 新增 `web/DecisionTimeline.tsx`，接入 `web/Operations.tsx` 与 `web/operations.css`：展示批准/执行、操作者、时间、前序、输入/结果哈希和订单旧值→新值。
- `server/taskPlan.ts`：删除“同单不同操作必然冲突”的无领域依据假设；退款与取消仍可分别审批，同操作运行中去重和领域规则不变。
- `web/Operations.tsx`：仅接受字符串 `currentVersion` 做撤回重同步；`null` 不再进入可能悬置的恢复分支。
- `tests/intent-batch-reference.test.ts`、`tests/decision-ledger.test.ts`、`tests/approval-dag.spec.ts`：锁完成/规划失败、前后快照、结果哈希、链顺序和真实页面。

**开发失败与修复**：初次直接调用不存在的局部 `recordDecision`，事务回滚；改为 `RuntimeContext.recordDecision` 后，又发现规划失败发生在执行 `try/catch` 外，随即将该路径也纳入事务。三个类型错误（API 导入与可选订单夹具）在浏览器验收前修复，批判者第 8 轮 D1 已消除。

**验证**：批量、决策、回执、撤回选择与人工交还合计 33/33；类型检查通过；订单改址裁决 UI Playwright 1/1 通过，构建通过。

**审查与风险**：独立批判者第 9 轮通过，另实测扩展回归 58/58、血缘组合 31/31、构建和改址浏览器用例。裁决行采用有界 JSON 快照，不替代外部 WORM/异地归档；动态策略冲突不能只靠“操作名不同”判断，应由具体业务规则表达。

## 第 10 轮：血缘反篡改、HubDesk 兼容修复与可复核性能

**问题**：批量 `operation` 可被改成与真实能力不同而仍然执行；组号和来源轮次未双向绑定；批量基准未经过真实规划；FlowStudio 在 SSE 删除当前流程后可能解引用 `undefined`。Ontology 终审还发现知识修订号类型错误和人工账号 ID 缺失。

**实际改动**：

- `server/intent.ts`、`server/taskPlan.ts`、`tests/intent-batch-reference.test.ts`：批量操作与实际内置能力/外部连接器交叉复核；`groupId` 双侧一致，`sourceMessageId` 绑定当前意图消息。新增操作串用、组号篡改、重启后血缘存活/再篡改用例。
- `scripts/bench-intent-batch.ts`、`tests/intent-batch-plan.test.ts`：真实经过 `planTurn → parseBatchReference → resolveBatchOrders → 逐笔 planTurn`，覆盖展开、歧义、竞争和 5/50/200 历史；每轮校验计划、调用、来源证据及状态不变，防止基准退化成空调用。
- `docs/intent-batch.md`、`docs/benchmarks/intent-batch.json`：记录方法、三轮原始值、中位数、运行环境和本机规划层口径。
- `web/FlowStudio.tsx`、`web/Voice.tsx`、`tests/flow-studio-delete.spec.ts`：按 HubDesk 只读基线修复删除竞态与实时转写/模拟文本下的空态互斥；两个 `pageerror` 浏览器回归。
- `server/decisionLog.ts`、`server/app.ts`、`server/tasks.ts`、`execution.ts`、`web/DecisionTimeline.tsx`：知识 `documentRevision` 按真实字符串保存，只关联同一意图/来源消息；HTTP 审批/回执/核销透传稳定账号 ID；所有决策显式区分沙箱与正式执行，UI 展示标记。
- `tests/decision-ledger.test.ts`：锁账号 ID、agent 403、知识字符串修订、同轮关联和沙箱标记。
- `tests/connection-quality.test.ts`、`tests/sandbox-runtime.test.ts`、`tests/topic.test.ts`：旧夹具的空 `model.value` 与第 3 轮契约冲突，改为显式模型 ID，生产校验不回退。
- 新增 `docs/harness-ontology.md`，同步 README、设计、人审和模型边界；统一登记第 8 轮首次不通过、修复后通过等真实审查历史。

**验证**：语义分片全部 `intent-*.test.ts` 650/650，其他定向 90/90、连接器 24/24；规划基准新增 5/5、批量组合 14/14。UI 分片 FlowStudio/回放/审批/Voice 合计 16/16。主线终审修复后决策与规划 8/8、原全量三处失败定向 18/18，类型检查通过。最终全量和完整浏览器结果在本文件末尾统一验收。

**性能（本机规划层，非 HTTP/模型/工具端到端）**：Apple M2 Pro、macOS arm64、Node 22；预热 5、正式 30、三轮中位数。两笔退款 P50/P95 0.06/0.20 ms，三笔取消 0.12/0.19 ms，四笔剩余取消 0.14/0.25 ms；歧义 0.03/0.12 ms；历史 5→200 条 P50 0.07→0.13 ms，未见平方级退化。原始数据与吞吐见[批量规划基准](intent-batch.md)。

**UI 同步边界**：FlowStudio/Voice 的兼容增量已落地，粒子相关 `meteorParticles` / `voiceParticles` 已完成下方所述最小适配。Customer 三档实时语音、SessionSignals/CallSignals、TTS 听评、TerminalDevices/坐席和 ModelVoices 依赖 ServiceCat 尚缺的根模块、事件或端点，未复制成死按钮；保留自有 simulator/SIM 功能，不用 HubDesk 整目录覆盖。该项是明确的功能依赖清单，不宣称整站像素级等同。

## 第 10 轮后的新增终审闭环

以下项目属于同一最终交付范围，不以新增阅读或重复测试冒充功能迭代。

### τ²-bench 客服适配与官方主榜矩阵

- 唯一官方协议来源为 [Sierra τ²-bench](https://github.com/sierra-research/tau2-bench) `9daa383b5fe51615248e320759c86a9e100ba5fa`；指标与动作语义同时对照[官方 evaluation 说明](https://github.com/sierra-research/tau2-bench/blob/9daa383b5fe51615248e320759c86a9e100ba5fa/docs/evaluation.md)和[τ²-bench 论文](https://arxiv.org/abs/2506.07982)。AgentClash `557d722c936101f144c391dadf52a7ee692ea2b3` 仅用于竞跑、密封回放和失败转回归的工作流对照；其客服包不是 Sierra 官方 τ² 环境。
- 本地适配器覆盖任务 schema、环境初始化、策略/工具协议、用户模拟器协议守卫、ServiceCat 真实 HTTP 会话/动作/审批/回执、最终状态与动作诊断、轨迹血缘、失败归因、真实评测回归和 Pass^k。Pass^k 是 k 次独立试验奖励均为 1 的合取，不是 pass@k。官方 core 三域的参考动作默认用于生成目标 DB，不冒充唯一正确路径。
- `tests/tau2/*.test.ts` 最终分片 71/71；真实本地 ServiceCat 跑批 10 条轨迹、8 条通过、2 条失败登记并重跑。关闭首个应用后在同一数据目录再启动，evaluation、badcase、sourceLink 仍可读取和比较。确定性 gold/stub 的 0.70/0.10 仅是本地 mock 结果，不是官方成绩。
- 官方当前 Standard 主榜为 7 个去重模型、8 条提交；`data/tau2/leaderboard-core.json` 保存每域和 overall Pass^1–4、版本、日期、trial/seed、用户模拟器、来源文件和 SHA-256。主榜与 legacy、Custom-only、banking-only、voice/demo 排除项分离。未公布的 API model ID 保持 `null`，所有真实联通默认未验证；官方参考分绝不写成 ServiceCat 跑分。
- 官方 Python 领域环境、语义/NL LLM judge、真实云模型和官方榜单提交仍未运行。完整方法和边界见 [`tau2-audit/audit.md`](tau2-audit/audit.md) 与 [`tau2-audit/leaderboard.md`](tau2-audit/leaderboard.md)。

### 多模型竞跑与回归

同任务竞跑已接离线/实时两种模式，实时模式复用现有模型网关；报告包含独立错误、transcript、机读评分、排序、密封回放和模型/输入哈希血缘。失败 outcome 可进入既有 badcase + Evaluation 持久化管线并重跑，离线 CI 脚本具有 0/1/3 退出码。第 12 轮起报告写入带 schemaVersion 与 SHA-256 校验的工作区 `race.sqlite`，原始/回放/rerun 和回归链接跨重启恢复；回放使用新 ID、零模型调用、零业务任务。模型矩阵的运行时绑定和契约验证见 [`race-closure.md`](race-closure.md)。

### 粒子与语音生命周期

`meteorParticles.ts` / `voiceParticles.ts` 已在保留 ServiceCat 品牌与 SIM 语义的前提下适配 HubDesk 粒子行为。流星由真实会话意图 diff 驱动，声云由 mic level、speaking、active 状态驱动；不是静态装饰。测试覆盖真实事件、桌面/窄屏、中英文、深色、reduced-motion、隐藏标签页暂停、事件解绑、canvas/RAF/observer 清理和 pageerror。

`docs/benchmarks/particle-perf.json` 保存三次真实 Chrome 与三次 Node 原始结果。浏览器每轮 1,322 个 RAF 样本，前后段均值约 16.666 ms、P95 16.7–16.8 ms，无 longtask、无 GC 后堆增长；Node 数值只代表粒子数学/分桶，不冒充浏览器合成成本。旧探针曾把 1,080 帧排空时间误算成一个 18 秒长帧，已修复并用 longtask 区间交叉验证，未把探针缺陷写成页面性能结论。

## 前十轮最终统一验收（2026-12-27，历史基线）

- **独立批判者最终 GO**：逐项反证撤回/审批边界、官方矩阵与来源哈希、绑定 400/404/DELETE、七模型五族 loopback、`realConnected=false`、竞跑评分反例、粒子生命周期、无关 provider 隔离和文档口径。最终复核未发现代码阻断。
- **全量 Node**：1,735 项，1,721 通过、14 跳过、0 失败。τ² 71/71、竞跑 9/9 均包含在该总数中，不能重复相加。
- **完整 Playwright**：714 项，707 通过、7 跳过、0 失败，40.8 分钟；最终复跑未触发重试。首轮的英文 `Fail` 旧断言和空 `model.value` 沙盒夹具已修正，三个时序失败均在隔离复跑通过后由最终完整复跑确认。
- **干净导出**：从最终暂存闭包导出后，`npm ci`、类型检查、构建、τ²＋竞跑 80/80 均通过；不再提交早期已实证缺依赖的最小文件集。
- **同一构建媒体**：`npm run capture:media` 先构建再执行 7/7 采集，并生成两条 GIF；manifest 的 buildHash 为 `12e324682ad1ef462e47a1e7efe15dfe021564dfcc98295ea36613b41bb5703c`。录屏 `.work/` 仅本机保留、可由脚本重建，不入库。
- **文档门禁**：79 份文档、217 处本地图片引用、177 个独立媒体文件，0 断链、0 空文件；三语 README、矩阵、竞跑、审批、粒子和性能索引已同步。
- **当时边界**：截至该历史基线，未运行官方云端榜单、真实 LLM 用户模拟器、语义/NL judge 或真实云凭据；Vertex 原生 `generateContent` 与竞跑报告恢复回放尚未实现，分别在第 11、12 轮补齐。`/loop 20min` 因无可用真实调度工具而未建立，未用系统 cron 冒充。

## 第 11 轮：Vertex 原生 Gemini 协议与异常完成反证（2026-12-28）

**实际改动**：`ModelConfig.provider` 最小新增 `vertex`，τ² 两条 Gemini 绑定由 OpenAI 兼容预留改为原生 `generateContent` / `streamGenerateContent?alt=sse`；保留官方 `vertex_ai/...` ID 用于血缘，实际路径使用去前缀模型 ID。请求覆盖 `systemInstruction`、`contents`、`generationConfig`，assistant 映射为 `model`，图片仍经 `vision === true` 双门控后使用 `inlineData`；响应读取 candidates 与 `usageMetadata`。凭据栏仅接受用户已签发的 OAuth access token，不自动交换或刷新，`realConnected` 继续为 false。

**批判与失败修复**：独立批判者复核官方 [Vertex inference 契约](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/inference)，发现非空但以 SAFETY/RECITATION/OTHER 等结束的候选会误计成功，以及 Vertex 模拟器会保存后在 resolver 才失效。新增反例首次实测 2 个失败；修复为仅 STOP/FINISH_REASON_STOP 正常完成，MAX_TOKENS 两种枚举继续归一为长度错误，其余异常 finishReason 拒绝计分；Vertex 作为 simulator 在绑定路由直接 409 且不写状态。另一次浏览器首跑因旧 `dist` 显示 3 个协议而失败，重建后 6/6 通过，未用旧构建验收。

**复测**：Vertex＋τ² 定向 **80/80**；类型检查 0 错误；矩阵/模型 UI Playwright **6/6**。真实 Vertex 云凭据和官方榜单仍未运行，loopback 通过不代表真实联通。

## 第 12 轮：竞跑报告版本化持久化与恢复回放（2026-12-28）

**实际改动**：新增 `server/raceStore.ts`，在每个工作区 `dataDir/race.sqlite` 独立保存报告与回归关联，不塞入 workspace 配置快照。每条记录带 `schemaVersion=1`、SHA-256 `bodyHash`、回放/重跑指向；原始报告、回放、fresh rerun、badcase/evaluation 链接均可经真实 close/reopen 恢复。回放使用新 `reportId`，原 outcome/lineage 不变；`originReportId` 贯穿嵌套回放，回放自身 `live=false`。UI 可重开历史、查看原始/重跑报告，并从原件血缘提升回归。

**批判与失败修复**：独立批判者实测发现历史列表会静默过滤损坏/旧版本行，违背审计可见性；新增列表反例首次失败（200 而非 500），修复为显式返回损坏原因和 reportId，UI 不再吞掉加载错误。另补嵌套回放根血缘和实时标记反例。开发期一次断言失败暴露测试清理位于断言之后、导致服务器未及时关闭，已改为 `try/finally`，不通过降低断言解决。

**复测**：race＋persistence Node **12/12**，race＋leaderboard Playwright **7/7**，类型检查/构建通过。worker 在批判修复前另跑全量 Node 1747 total / 1733 pass / 14 skip / 0 fail；最终全量以第 13 轮统一复跑为准。竞跑与回放仍不创建业务 session/task，真实云模型未调用。

## 第 13 轮：跨界面血缘恢复、集成回归与媒体闭包（2026-12-28）

**实际改动**：RaceHub 打开原始、回放或 rerun 报告时读取持久化 `/links`，按 badcase 去重展示原件→评估/回归→重跑，支持重载后从历史恢复；promote 后重新读取链接，rerun 回退链包含 `rerunOf.reportId`，没有 rerun 时不显示死按钮。历史报告损坏时新增可见错误横幅，不再只有空列表或瞬时 toast。媒体场景加入 Vertex 原生徽章和竞跑关联链断言。

**批判与失败修复**：独立集成批判发现截图虽已更新，但 approval/voice GIF 未登记到当前 buildHash 清单且早于本轮源视频。`verify-docs-media.ts` 新增当前 dist 哈希、记录版本、GIF 注册/非空和源时间戳门禁，修复前实测 2 个 manifest 问题；完整 `capture:media` 重拍并渲染后归零。另加损坏历史 UI 反例，修复前因 `.race-history-error` 不存在而失败，补持久错误横幅后通过。首轮完整 Playwright 另发现 FlowStudio 在目标节点未测量时过早全局 fit；改为有界 RAF 等待尺寸后聚焦。全量 Node 的偶发 discovery-assets 异常定位为 mock timer 快进触发已关闭连接的 undici 定时器，改为在 `finally` 中用 `timers.reset()` 于环境销毁前恢复真实计时器，修复后全量回绿。审批、τ²、粒子和偏好未放宽生产校验。

**复测**：race＋persistence＋Vertex Node **20/20**；τ² **72/72**；审批/意图/粒子/偏好组合 Playwright **34/34**；最终媒体 **7/7**＋GIF 2 条；竞跑浏览器 **3/3**；79 份文档、217 处引用、177 个独立媒体，断链/空文件/媒体清单问题均为 0。最终 buildHash 为 `1eedfefe41197d93a5832d376dbc7defd5ac2ece4ff5370c3d319db2e62b6451`。完整全量结果见下方最终验收。

## 第 11～13 轮最终统一验收（2026-12-28）

- **全量 Node**：1,747 项，1,733 通过、14 跳过、0 失败；包含 τ² 72、race 9、race persistence 3、Vertex 8，分片数不得重复相加。
- **完整 Playwright**：714 项，707 通过、7 跳过、0 失败，41.2 分钟且未触发重试。此前 FlowStudio 聚焦失败经有界测量等待修复后，由本次完整复跑确认。
- **同一构建媒体**：`capture:media` 构建、7 场景、2 条 GIF 全部通过；buildHash `1eedfefe41197d93a5832d376dbc7defd5ac2ece4ff5370c3d319db2e62b6451`，manifest 包含源视频、裁帧和 GIF 血缘。
- **干净导出**：从最终提交创建隔离工作树，`npm ci`、类型检查、构建通过；τ²＋race＋persistence＋Vertex **92/92**，媒体清单在仅含提交文件的环境中同样通过。
- **文档与卫生**：79 份文档、217 处引用、177 个独立媒体，0 断链、0 空文件、0 媒体清单问题；package.json/package-lock 无新增变化，无凭据或删除项混入三轮增量。
- **边界**：真实 Vertex/其他云模型凭据、官方云端榜单、真实 LLM 用户模拟器、语义/NL judge 仍未运行；Vertex 不自动交换/刷新 OAuth token，loopback 通过不等于真实联通。`/loop 20min` 仍未建立，因为当前没有真实调度工具。
