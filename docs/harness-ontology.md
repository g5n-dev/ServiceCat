# Harness / Ontology 决策闭环与企业边界

本文描述当前代码实际提供的决策契约，不把规划、沙箱、审批或日志中的任一单点宣称为完整闭环。逐轮差异和失败修复见[十轮优化记录](harness-iterations.md)。

## 1. 同一本体上的对象、逻辑与动作

| 层   | 当前实现                                                                        | 运行时约束                                                                            |
| ---- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 对象 | `Session / Message / Intent / Task / Capability / Order / Knowledge` 及本体标签 | 以稳定 ID、来源消息和版本关联，不用显示文案代替对象身份                               |
| 逻辑 | 规则、DSL Flow、费用/订单条件、知识检索与人工策略                               | `flowRules.ts` 校验节点和边；`taskPlan.ts` 在派发前重新检查配置指纹、来源、条件和操作 |
| 动作 | 内建能力、HTTP、MCP、A2A、端侧回执与人工核销                                    | 模型只提出回复或沙箱建议；实际动作必须进入任务调度与权限/审批路径                     |
| 决策 | 人、智能体和执行结果形成有序 `task_decisions`                                   | 每行追加、不可 UPDATE/DELETE，记录前序 ID、输入/结果哈希与有界快照                    |
| 呈现 | 会话、审批分支、任务详情、决策时间线和异常恢复                                  | UI 只调用服务端 API，不在浏览器中绕过审批或版本门禁                                   |

本体标签的检索/复核不会自动产生业务写权限。反过来，任务中的能力引用也不会把整张国谱标记为“已执行”。

## 2. 决策闭环

```text
客户原话 / 员工操作 / 外部回执
  → 意图与实体（含批量展开来源）
  → 规则 / DSL / 知识与策略快照
  → 任务规划及能力绑定
  → 本地检查或沙箱（无外部副作用）
  → 运行时权限、配置指纹、撤回与竞争复核
  → 需要时人工批准（409 版本重同步）
  → 有界、可超时的工具调用或内建写回
  → 执行结果 / 外部回执 / 人工接受、驳回或核销
  → 不可变裁决链与员工可见时间线
```

关键防线：

- `server/access.ts` 和 `server/app.ts` 对身份、角色和任务操作做服务端 enforcement；隐藏按钮不是权限实现。
- `server/intent.ts`、`server/batchReference.ts` 将批量真实原话与内部解析子句分开；来源消息、单号和操作不一致时拒绝规划。
- `server/tasks.ts` 在派发前再次调用规划检查；规划拒绝与失败状态、事件、决策行在同一事务提交。
- 外部调用使用稳定任务 ID/幂等约束、超时和不确定状态。无法确认结果时不得自动重放写操作。
- 人工批准携带撤回版本；另一窗口改变决定后，已知 409 可重新核对，未知 409 保持锁定。
- 回执只登记已匹配任务，不重放原动作；人工接受/驳回只改变后续执行资格，不伪造外部业务结果。

## 3. 数据血缘与审计

`task_decisions` 当前记录：

- 任务、会话、意图、trace、租户、动作、操作者稳定账号 ID/显示名、时间、结论及沙箱/正式标记；
- 输入哈希、有界输入快照、任务配置指纹；
- 策略修订、规则/Flow、提示词版本及同一意图/来源消息实际命中的知识文档字符串修订号；
- 审批类的订单变更前快照；完成/失败/不确定类的执行后快照、结果哈希及有界结果快照；
- 同一任务的前序裁决 ID。

读取 API 为 `GET /api/tasks/:id/decisions`，客户和 agent 身份为 403；查询还按当前工作区租户过滤。任务详情的「决策与执行记录」展示操作者、时间、前序、输入/结果哈希及订单旧值→新值。

事件留存裁剪不删除决策台账，数据库触发器拒绝更新和删除。空 trace 保持为空，不补造关联。审批前快照的读取时点是审批/控制裁决时，不是最初规划时；需要规划时订单状态时应另行保存规划快照。当前实现是单工作区 SQLite 的不可变应用台账，不等同于外部 WORM、异地归档、可信时间戳或外部 ERP 的独立审计证明。

## 4. 权限、审批、写回和回执边界

- 管理员执行任务控制；员工读取受角色约束；客户只看到投影后的会话与结果，不能读取内部裁决快照。
- 沙箱探索只给模型最小化检查上下文，模型输出不直接转换为工具调用或批准。
- 写回前复核配置、来源、订单状态、撤回决定和相同操作的运行中竞争。不同业务操作不必然冲突，须由具体领域规则判断，不能用操作名不同一概阻断。
- 已派发外部写操作出现超时或保存失败时进入不确定/人工核实，避免“网络失败=业务未执行”的错误假设。
- 本地订单是演示/内建记录。连接真实 ERP 时，ERP 保持业务事实和问责记录系统地位；本地回执、裁决与核销不能替代 ERP 流水、对账和补偿流程。

## 5. 模型可替换与企业主权

模型通过 `ModelConfig`、gateway 和 transport 替换，Harness 不依赖某一厂商。当前支持范围以预设目录和后端 provider/schema 为准，不为未接入供应商显示死按钮。

τ²-bench 当前 Standard 客服主榜的 7 个去重模型、8 条提交均有可编辑部署映射；GPT-5.2 用户模拟器单独配置。OpenAI/Anthropic 复用现有传输，Qwen/GLM 通过 OpenAI 兼容 endpoint 接入，Gemini 使用 Vertex 原生 `generateContent` / `streamGenerateContent?alt=sse`。七模型五族 loopback 契约与 UI→竞跑链已测，真实云凭据联通和官方榜单运行未做；Vertex 需完整项目/地域端点和已签发 OAuth access token，不自动交换或刷新凭据。官方 Pass^k 与本地结果分开保存，详见[榜单来源](tau2-audit/leaderboard.md)和[适配闭环](tau2-audit/audit.md)。

| 控制          | 已实现                                                                      | 没有被该控制证明的事项                         |
| ------------- | --------------------------------------------------------------------------- | ---------------------------------------------- |
| 图片输入      | 仅对话模型且 `vision === true` 时发送图片；UI 显式开启，旧配置默认文本-only | 上游零留存、不训练、图片缓存期限或区域合规     |
| 文本/音频传输 | 按所选模型和语音供应商发送必要内容                                          | 供应商 DPA、Beta 条款、跨境和受限内容许可      |
| 本地留存      | 本地设置和事件裁剪                                                          | 上游服务的数据删除或 ZDR                       |
| 本机模型      | 可减少向第三方发送内容                                                      | 本机磁盘、备份、日志和模型文件自身安全         |
| 模型替换      | 协议适配、预设、能力声明与传输末道检查                                      | 不同模型质量等价、自动能力探测或供应商合同承诺 |

上线前必须单独确认 DPA、ZDR、训练使用、缓存、区域路由、主机白名单和备份策略。当前代码没有通用区域/主机白名单，也没有上游合同证明。

## 6. HubDesk UI 同步口径

只读基准为 HubDesk `origin/main@39236e977670525bd7c8259026727044296dce5e`，ServiceCat 保留自身品牌、SIM/终端能力和在途功能。采用三方对照，不用 HubDesk 整目录覆盖。

已落地的分片包括模型分组/预设/图片能力开关、会话动效偏好容错与可访问性、训练选择状态、审批 409 恢复和裁决时间线。其他 Voice/Customer/Terminal/FlowStudio 增量以第 10 轮记录和最终测试结果为准。

后续语音同步已接入[访客三档语音与意图预判](guest-voice.md)，并为 SIM 终端补上[原声等待预算](realtime.md#限制原声候选等待时间)。访客原声复用 ServiceCat 的接待短句校验，模型预判复用智能体绑定的工作区模型和预算。中间结果只供提示与本地只读预取，正式任务仍归原有会话规划与审批流程处理。

`SessionSignals / CallSignals / TtsListening / ModelVoices` 等依赖 ServiceCat 尚未具备的数据契约或端点，不能仅复制视图制造空数据或死按钮。`meteorParticles / voiceParticles` 已按真实意图与语音状态完成最小适配，并覆盖生命周期和性能归档。其余缺失依赖必须列入迭代记录，后续先补根模块再接 UI。

## 7. Harness 验证入口

```bash
npm run typecheck
npm run build
bash scripts/verify-intent-flow.sh
node --import tsx --test tests/model-data-governance.test.ts tests/decision-ledger.test.ts
npx playwright test tests/approval-dag.spec.ts tests/intent-withdrawal-choice.spec.ts tests/servicecat-model-presets.spec.ts
npx tsx --test tests/tau2/*.test.ts tests/race.test.ts tests/voiceParticles.test.ts tests/particlePerf.test.ts
npx playwright test tests/tau2-leaderboard.spec.ts tests/race.spec.ts tests/particle-fields.spec.ts tests/particle-dark.spec.ts
npm run capture:media
npx tsx scripts/verify-docs-media.ts
```

全量 Node、完整 Playwright 组合和批量性能以第十轮的最终实测为准。真实云模型、生产 ERP、外线电话和外部合同核验不在本地合成测试的通过范围内。
