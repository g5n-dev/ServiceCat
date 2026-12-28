<p align="center">
  <b>简体中文</b>　·　<a href="README.en.md">English</a>　·　<a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="docs/brand/banner.png" width="100%" alt="ServiceCat · 客服喵">
</p>

<h1 align="center">客服喵 · 语音与文字客服工作台</h1>

<p align="center">
  客户说一句话，智能体查单、发卡片，需要确认时交给人工。<br>
  运营可以回到任意一轮，找出误判，用原话验证下一版策略。
</p>

<p align="center">
  <a href="#快速开始"><b>快速开始</b></a> · <a href="#设计说明">设计说明</a> · <a href="#人工审批">人工审批</a> · <a href="#从通话到回归">从通话到回归</a> · <a href="#工作台">工作台</a> · <a href="#指标与对比">指标与对比</a> · <a href="#训练标注">训练标注</a> · <a href="#性能实测">性能实测</a> · <a href="#验证结果">验证结果</a>
  <br><sub><a href="docs/metrics.md">11 层评测 · 43 项指标</a>　·　<a href="docs/training.md">8 种训练标注 · 10 种 JSONL 格式</a>　·　<a href="docs/guide.md">完整手册</a></sub>
</p>

![语音查单实录，字幕随说话更新，识别到订单查询后显示订单状态卡片](docs/showcase/voice.gif)

<p align="center"><sub>Chrome 实录 · 合成中文录音通过虚拟麦克风输入 · 本机 Whisper 识别 · 示例订单 · GIF 无声</sub></p>

## 快速开始

本轮 Harness / Ontology / UI 验收记录见 [十三轮优化与验证记录](docs/harness-iterations.md)，代码差异、批判复审、测试命令和限制逐项可查。共享对象、动作权限、审计血缘、ERP 与模型主权边界见[决策闭环契约](docs/harness-ontology.md)。

### τ²-bench Standard 客服模型矩阵

当前官方 Standard 主榜的 **7 个去重模型、8 条提交均可配置映射**：OpenAI、Anthropic、Qwen（vLLM / DashScope 兼容）、GLM（Zhipu 兼容）与 Gemini（Vertex 原生 `generateContent` / SSE）支持可编辑模型 ID 和 Base URL，GPT-5.2 也可独立配置为评测用户模拟器。七模型五族 loopback 契约已通过；真实云凭据联通和官方榜单运行均未执行，Vertex 需用户自行提供完整项目/地域端点及已签发 OAuth access token，应用不交换或刷新凭据。官方 Pass^1–4 仅作参考，不是 ServiceCat 自测成绩。竞跑报告现以带版本和 SHA-256 完整性校验的 `race.sqlite` 持久化，支持重启后恢复、非覆盖回放及原始轨迹—回归—重跑关联。

![τ²-bench Standard 客服模型矩阵](docs/screenshots/harness-round10/tau2-standard-matrix.png)

[榜单来源与排除规则](docs/tau2-audit/leaderboard.md) · [真实对话、审批、回执与失败回归](docs/tau2-audit/audit.md) · [同任务竞跑与密封回放](docs/race-closure.md)

文字演示只需 **Node.js 22.16 或更高版本** 和 npm。以下命令适用于 macOS 和 Linux，首次启动关闭 Ollama 探测，使用内置规则和示例订单，无需 API 密钥。

```sh
git clone https://github.com/g5n-dev/ServiceCat.git
cd ServiceCat
npm ci
SERVICECAT_DETECT=0 npm run dev
```

同一个数据目录只能由一个服务写入。升级前请先停止旧版服务。运行时保留 `studio-writer.sqlite`，进程退出后锁自动释放。[工作区与审批验证](docs/intent-mixed.md)

打开两个标签页，体验一笔需要人工确认的业务。

| 在哪里 | 做什么 | 预期结果 |
| --- | --- | --- |
| [客户入口](http://127.0.0.1:4318/chat) | 选择「以访客身份咨询」，发送 `查询订单 SC20260519 的物流` | 显示运输进度和预计到达时间 |
| 同一会话 | 发送 `取消订单 SC20260518`，注意这是另一笔未发货订单 | 客户看到待审批提示，订单仍未发货 |
| [员工工作台](http://127.0.0.1:4318/studio#executions?tab=approval) | 用 `admin` 和首次启动生成的 `.data/admin-password` 登录，在「业务操作 → 待审批」核对单号，批准并确认 | 示例订单变为已取消，客户收到一次回执 |

<details>
<summary><b>开启本机语音和对话模型</b></summary>

先停止开发服务，再运行 `npm run local`。在 Apple Silicon Mac 上准备 Rust、CMake、Clang、FFmpeg 和系统中文音色 Tingting。首次启动会下载并校验约 148 MB 的 Whisper base 权重。

全新工作区会尝试配置语音。若已跑过文字演示，请在「模型接入」配置 ASR 和 TTS，或在另一终端运行 `npm run voice:configure`。进入「语音交互」点「测试语音链路」，确认通过后再开启麦克风。

可选用 Ollama、OpenAI 兼容接口或 Anthropic。管理员在页面测试连接并保存，应用会持久化模型配置。使用外部服务前请核对数据发送范围和费用。[模型与语音接入](docs/models.md)

</details>

## 设计说明

**复盘一轮对话时，可以对照三类记录。** 客户原话说明需求，任务依赖图说明哪些操作可以继续，人工标注说明哪里需要改进。回看时能从指标追到原轮次，改写建议也不会覆盖原回复。

![一轮对话从 React 入口经租户运行时到业务操作，下方是语音、存储和知识模型服务](docs/design/runtime-zh.svg)

| 设计决策 | 在工作台中如何体现 |
| --- | --- |
| 客户、坐席、运营、管理员分开 | 客户只看自己的咨询，坐席看等待队列，运营看意图和任务，管理员看接入、用量及审批。[角色大盘](docs/dashboard.md) |
| 声学信号与语义联合判断 | Rust 检测起话和分段，工作台结合短附和、停止和新诉求决定是否中断播放。[打断策略](docs/agent-evolution.md) |
| 呼入与呼出仿真 | 呼入由客户先说，呼出先说明来意并确认是否方便。可为呼入、呼出开场和确认后分别配置自适应底噪、打断方式和词表。[配置示例](docs/guide.md#呼入呼出和自适应打断) |
| 先核对依赖，再执行业务 | 待审分支可以预览，已执行的端侧动作走回执复核。查看或标注会话不会重放操作。[审批流程](docs/human-review.md) |
| 先用同一批样本验证改动 | 回放对比后检查门禁、审批和发布记录。这里的 A/B 是离线比较，线上效果另行观测。[策略上线](docs/strategy-workflow.md) |

[详细设计说明](docs/design.md) · [工作台导航](docs/navigation.md) · [企业接入](docs/connectors.md) · [模型与语音](docs/models.md)

## 人工审批

客户要求撤单时，管理员可以核对原话、订单和后续步骤。**点击分支只预览影响，确认后才提交。** 如果端侧已经完成操作，可登记回执，交由管理员复核。审核结果决定后续任务是否继续，服务端不会重新执行这笔撤单。

![访客查物流后申请撤单，管理员预览审批分支并批准，访客收到回执](docs/showcase/approval.gif)

[分支图大图](docs/showcase/branches.png) · [访客回执](docs/showcase/result.png) · [审批与沙箱探索](docs/human-review.md) · [端侧回执协议](sdk/action-receipts.md)

## 从通话到回归

客户问“这副耳机还在质保期吗？”，系统没有识别出知识查询。在轮次复盘或分层评测点 **转回归用例**，就能从这句原话开始修复。

1. 筛选原始异常，核对并脱敏原话，选定智能体和预期意图。每批最多 30 条，缺失的预期由人补充。
2. 点 **沙盒试跑**，查看路由和模拟工具步骤。从失败项跳到意图规则，返回时保留草稿。保存规则立即生效，返回后需要重新试跑。
3. 确认收录后点 **查看本次用例 → 只运行本批**。正式回归按已保存的路由规则判断，不调用外部业务服务。保存版本仍需通过全量回归。

[![六条合成样本中一条质保咨询未通过，可直接查看对应规则](docs/screenshots/regression-review.png)](docs/voice-agent-review.md)

涉及前文时，在轮次详情点 **分支回放**，改写这句话并追加追问。下图中，原话接回第一笔订单的审批，改写后查询另一笔订单。两条分支都使用示例订单和模拟回复，不改动真实任务。

[![分支回放对照待审批的撤单和另一笔订单的查询](docs/screenshots/branch-replay.png)](docs/voice-remote-review.md#分支回放)

[从 PostgreSQL 或 MySQL 只读视图导入](docs/database-import.md)默认只演练，显式添加 `--apply` 才会写入评测批次。两种数据库也可单独保存[个人大盘](docs/dashboard.md)。核心会话与业务任务继续使用 SQLite。

## 工作台

| **知识星图** · 从实体追溯知识来源 | **会话对比** · 按轮次或原话对齐 2–4 段会话 |
| --- | --- |
| [![知识星图](docs/screenshots/knowledge-map.png)](docs/knowledge.md) | [![多会话对比](docs/screenshots/session-compare.png)](docs/quality.md#多会话对比) |
| **分层评测** · 按已有证据计算指标 | **策略对比** · 用同一批样本核对变化 |
| [![分层评测](docs/screenshots/evidence.png)](docs/evidence.md) | [![策略对比](docs/screenshots/policy-comparison.png)](docs/strategy-workflow.md) |
| **能力接入** · 授权智能体、绑定意图后试聊 | **个人大盘** · 确认指标与时间范围后保存 |
| [![能力接入](docs/screenshots/connector-rehearsal.png)](docs/connectors.md) | [![个人大盘](docs/screenshots/dashboard-preview.png)](docs/dashboard.md) |

- **接待与转人工**　语音和文字共享意图规则。可配置父子意图、优先级、等待话术，以及声学和语义联合打断。[打断策略](docs/agent-evolution.md) · [卡片设计](docs/screenshots/cards.png)
- **复盘与标注**　会话 APM 串起识别、意图、模型和工具调用。将异常轮次收录为 Badcase，分发给员工独立标注，分歧交给人工裁决。[轮次复核](docs/quality.md) · [标注统计](docs/quality.md#标注统计)
- **评测与发布**　导入录音、CSV、JSON 或日志。有音频可测停顿和重叠，有转写与调用日志可进一步定位错误。运行策略支持离线 A/B 回放、可配置门禁、审批、发布和复验。[评测 SDK](sdk/README.md) · [版本与回滚](docs/strategy-workflow.md)
- **团队与接入**　租户分别管理账号、模型、会话和知识。按功能、租户和模型核对 Token 用量，区分实报和估算。界面支持简体中文与英文。[角色大盘](docs/dashboard.md) · [SCIM 2.0 用户同步](docs/employee-directory.md) · [HTTP、MCP 与 A2A](docs/connectors.md)

## 指标与对比

分层评测内置 **11 层、43 项指标**。可计算范围由输入证据决定。有录音可先分析静音，分离双方声道的双轨录音还可分析重叠，增加参考转写、意图标注、打断判断或调用日志后，再逐层定位问题。

| 想回答的问题 | 先看哪些数 | 去哪里核对 |
| --- | --- | --- |
| 客户说完后为什么等了很久？ | 停说至起播 P95、ASR 耗时、模型首字、工具调用耗时 | [会话 APM](docs/screenshots/session-apm.png) · [系统 APM](docs/screenshots/system-apm.png) |
| 客服听错了，还是漏办了一件事？ | 字错率 CER、首意图准确率、完整意图序列匹配率、意图完成率 | [分层评测](docs/metrics.md#分层评测) · [对比会话](docs/quality.md#多会话对比) |
| 打断更及时了，是否也更容易打错？ | 误打断率、漏打断率、打断延迟与各自有效样本数 | [六个打断指标](docs/metrics.md#六个打断指标) |
| 哪个租户、功能或模型带动用量增长？ | 调用次数、输入与输出 Token、实报与估算、预算使用率 | [用量与预算](docs/metrics.md#token-与预算) · [租户视图](docs/screenshots/tenant-usage.png) |
| 标注分发后有没有真正复核？ | 标注进度、双评一致率、独立裁决采纳率与平均用时 | [标注口径](docs/metrics.md#标注与轨迹) · [员工统计](docs/screenshots/annotation-stats.png) |
| 新策略可以发布吗？ | 有效配对数、通过率、退步数、拦截率与待处理 Badcase | [实验和门槛](docs/metrics.md#策略实验与门槛) · [发布页面](docs/screenshots/release-process.png) |

### 用三条样本跑一次对比

下面是合成示例。完成 `npm ci` 后在项目根目录运行，用工作台相同的解析和评测代码读取 [A 批次](docs/examples/eval-a.csv) 和 [B 批次](docs/examples/eval-b.csv)。无需启动服务或接入模型。

```sh
node --import tsx docs/examples/compare.mjs
```

| 指标 | 基线 A | 候选 B | 有效配对 |
| --- | ---: | ---: | ---: |
| 实际打断率 | 66.7% | 66.7% | 3 |
| 打断判定准确率 | 33.3% | 100% | 3 |
| 首意图准确率 | 100% | 100% | 3 |
| 完整意图序列匹配率 | 66.7% | 100% | 3 |
| 停说至起播 P95 | 680 ms | 500 ms | 2 |

**两版都打断了两次，但打断的对象不同。** A 漏掉了一次应打断的请求，又误打断了一次附和。B 还缺少一条起播时间，因此最后一行只有两对。若门槛要求至少三对，延迟指标仍然证据不足。

[指标定义、分母与算例](docs/metrics.md) · [导入自己的数据](docs/evidence.md) · [比较脚本](docs/examples/compare.mjs)

## 训练标注

用运营或管理员账号进入 [评测与观测 → 质检与标注 → 训练标注](http://127.0.0.1:4318/studio#quality?tab=training)。从会话选取起止轮次，标出最早的错误、关键轮和建议回复，最后单独评价整段结果。未复核的轮次保持未评。

<p align="center">
  <a href="docs/training.md"><img src="docs/showcase/trajectory.gif" width="610" alt="逐轮复核改址咨询，定位第二轮上下文错误，补充建议并保存为部分解决"></a><br>
  <sub>Chrome 实录 · 三轮合成咨询 · 画面已裁切并调整停留时间</sub>
</p>

| 标注方式 | 导出内容 | 使用场景 |
| --- | --- | --- |
| 标准答案、单条评分、多维评分 | 参考回复、0–100 分、各维度 1–5 分 | SFT、绝对质量评价与奖励设计 |
| 两两偏好、多条排序 | 胜负对或有序回答。四条排序可生成六个偏好对，平局跳过 | Reward Model、DPO |
| 多轮轨迹 | 原始消息、逐轮判断、关键轮、建议回复、结果和总分 | 多轮 Agent 评测与复盘 |
| 单次奖励、组内奖励 | 策略、采样 ID、回复、原始奖励及组内标准化奖励 | PPO-RLHF、GRPO 数据准备 |

管理员可预览并下载 JSONL。工作台负责采样、标注和导出，模型权重训练由外部训练器完成。[标注指南](docs/training.md) · [查看这条 JSONL](docs/examples/trajectory.jsonl) · [标注详情](docs/screenshots/trajectory-summary.png)

## 性能实测

2026-12-16 · Apple M2 Pro · 10 核 · 32 GiB · macOS 26.3 · Node.js 25.8.0

每个场景独立运行三轮，下表取各项指标的三轮中位数。HTTP 客户端与服务端分进程运行，每轮 400 个会话，使用本机 SQLite、规则和模拟订单。表中只计正式消息请求，不含大模型推理或语音处理。

![查单并发从 1 到 64 的吞吐和 P95 延迟](docs/design/order-load.svg)

<sub>首版公开基准，本次从原始记录复算。</sub>

| 场景 | 并发 | 请求/秒 | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 查单 | 1 | 1,236 | 0.74 ms | 1.20 ms | 1.80 ms |
| 查单 | 16 | 1,555 | 8.94 ms | 18.16 ms | 20.00 ms |
| 查单 | 64 | 1,591 | 38.02 ms | 41.66 ms | 77.83 ms |
| 查单、条件撤单、咨询营业时间 | 16 | 729 | 19.10 ms | 39.83 ms | 41.83 ms |

并发从 16 提到 64，查单吞吐量只增加约 2%，P95 却增长到原来的 2.3 倍。部署时还需用真实模型、业务接口和网络条件做容量测试。

| 另一种测量视角 | 样本 | 结果 |
| --- | --- | --- |
| Chrome 点击发送到查单结果可见 | 4 组访客与坐席，每轮 100 次 | P95 **48.8 ms** |
| 访客与坐席互发消息到对端可见 | 每个方向每轮 100 次 | 访客发出 P95 **57.7 ms**，坐席发出 P95 **55.3 ms** |
| Rust + Whisper base · Metal | 3 句合成中文短句，单并发，45 次转写均与预期一致 | 服务端处理中位数 **96 ms**，不含采音、断句或回复 |

[Rust 语音并发实测](docs/voice-remote-review.md) · 本地默认启用两个共享权重的 Whisper 解码器。四并发下整批完成更快，单请求中位数有所上升。单访客可设置 `SERVICECAT_ASR_WORKERS=1`。

[测量方法与复跑命令](docs/benchmarks/README.md) · [18 组原始结果](docs/benchmarks/local.json) · [历史长会话测试](docs/performance-2026-12-15.md)

## 架构与验证

| 模块 | 职责 |
| --- | --- |
| [React 工作台](web/) | 客户入口、坐席收件箱、运营配置、评测和链路图 |
| [TypeScript 服务](server/) | 身份与租户、语义打断、意图路由、知识召回、模型调用、审批、SQLite 与 SSE |
| [Rust 语音服务](voice/) | PCM 重采样、语音活动检测、分段、Whisper 转写、系统语音合成和录音分析 |
| [接入工具](sdk/) | 评测数据采集、目录同步、操作回执和运营助手 |

### 验证结果

2026-12-28 · 最终全量 Node 共 1,747 项（1,733 通过、14 跳过、0 失败）；完整 Chrome 共 714 项（707 通过、7 跳过、0 失败，41.2 分钟且未触发重试）。同一最终构建的媒体采集 7/7、GIF 2 条和文档媒体完整性门禁均通过；干净导出经 `npm ci`、构建及 τ²／竞跑／Vertex **92/92** 复测。跳过项需要相应外部集成，不代表已验证真实云服务或电话线路。

[语音 Agent 设计审查与本轮实测](docs/voice-agent-review.md) · [逐场景浏览器轨迹](docs/interaction-coverage.md) · [数据库接入验收](docs/database-import.md#可选的本机集成验收)

`npm run verify:interactions` 构建应用并从 Chrome 轨迹检查页面请求。构建后可用 `npm run screenshots -- --workflows` 在临时租户重拍上面四张工作流截图。

#### 历史基线

从 [`7d25ecb`](https://github.com/g5n-dev/ServiceCat/commit/7d25ecbc1e7258d657b2385cfd257becaede1e39) 导出干净副本，安装锁定依赖后验证。[查看环境、命令、构建警告和逐项记录](docs/benchmarks/verification.json)

| 检查 | 实测结果 | 范围 |
| --- | --- | --- |
| 构建与架构 | 构建通过，310 个模块，0 项违规，0 个依赖环 | TypeScript、Vite 和模块边界 |
| 默认 Node 测试 | 831 通过，0 失败，11 跳过 | 9 项需 Rust 语音服务，2 项需 Ollama |
| Chrome 训练标注 | 7 / 7 通过 | 轮次回看、草稿恢复、修订中删除记录、窄屏、偏好与导出。采样使用本机模拟接口 |
| Chrome 界面与审批 | 27 / 27 界面用例、9 / 9 业务用例通过 | 菜单权限、图谱、下拉框、日期、会话对比、审批分支与回执去重 |
| 训练模块覆盖率 | 行 100%，分支 98.48%，函数 100% | 仅 [领域逻辑](training.ts)、[服务接口](server/training.ts)、[采样](server/trainingSampling.ts) 三个文件 |

```sh
npm run verify:architecture
npm run build
npm test
npm run e2e -- tests/approval-dag.spec.ts tests/ui-operations-chain.spec.ts
npm run e2e -- tests/graph-style.spec.ts tests/select-fields.spec.ts tests/date-fields.spec.ts tests/session-compare.spec.ts tests/workspace-menu.spec.ts
npm run e2e -- tests/training.spec.ts tests/training-links.spec.ts
node docs/benchmarks/summarize.mjs
node docs/design/diagrams.mjs --check
```

浏览器测试默认使用 Chrome。语音和本机模型集成测试另需相应服务。[验证说明](docs/verification.md) · [功能验收](docs/acceptance.md) · [工作台导航](docs/navigation.md)

> 服务默认仅监听本机。订单、物流和电话场景使用演示数据或仿真。对接真实业务前请先在沙盒验证工具权限、审批条件和失败处理。请勿提交 `.data/`、模型密钥或真实客户资料。
