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
  <a href="#快速开始"><b>快速开始</b></a> · <a href="#设计说明">设计说明</a> · <a href="#人工审批">人工审批</a> · <a href="#工作台">工作台</a> · <a href="#指标与对比">指标与对比</a> · <a href="#训练标注">训练标注</a> · <a href="#性能实测">性能实测</a> · <a href="#验证结果">验证结果</a>
  <br><sub><a href="docs/metrics.md">11 层评测 · 43 项指标</a>　·　<a href="docs/training.md">8 种训练标注 · 2 项附加评测 · 12 种 JSONL 格式</a>　·　<a href="docs/guide.md">完整手册</a></sub>
</p>

![语音查单实录，字幕随说话更新，识别到订单查询后显示订单状态卡片](docs/showcase/voice.gif)

<p align="center"><sub>Chrome 实录 · 合成中文录音通过虚拟麦克风输入 · 本机 Whisper 识别 · 示例订单 · GIF 无声</sub></p>

## 从分叉点调试和编排

在 [轮次观测](http://127.0.0.1:4318/studio#quality?tab=metrics) 点 **有分支**，按「分支 · 2」找到有两条直接分支的轮次。展开原话就能看到每条路径的第一句新问题。点「对比分支」进入分支树，拖动滑杆逐轮核对原话、回复、意图、工具与状态、Tvoice。按 Esc 回到原轮次。实时会话的原话下也有同一个入口。

<p align="center">
  <a href="docs/clarification.md"><img src="docs/showcase/turn-branches.png" width="49%" alt="查单原话的两个分支，右侧核对预取与实际调用"></a>
  <a href="docs/showcase/branch-evidence.png"><img src="docs/showcase/branch-evidence.png" width="49%" alt="树状对比查物流与待澄清的取消或退款请求"></a>
</p>

[筛选分叉点](docs/showcase/turn-filters.png) · [轮次内的分支](docs/showcase/turn-branches.png) · [嵌套路径对比](docs/showcase/branch.png) · [编排与验收手册](docs/clarification.md)

| 需要调整的行为 | 工作台入口 | 验收方式 |
| --- | --- | --- |
| 听错、同音或意图冲突 | 智能体 → 配置 → [消歧话术](docs/showcase/clarification.png) | 管理员可调 ASR 阈值（默认 0.70）、只读候选合并与六类追问。说「取消订单还是申请退款」，确认先追问、无任务。低置信度也不会撤销原审批 |
| 偏题后接着办理 | 智能体 → 配置 → [主题约束](docs/showcase/guidance.png) | 指定受理主题和引导轮次。[边界和引导](docs/clarification.md#两组话术如何编排)各可独立添加、排序和预览 1–8 条话术。用 `{topic}` 和 `{next}` 接回待补问题。改址缺单号时偏题，回来应继续核实单号 |
| 复用上下文 | 轮次详情 → 分支调试 | 覆盖沙盒状态，继续提问或再分叉。按父会话和原消息 ID 归属，重复原话、继承历史和隔代分支不重复计数 |
| 核对音色 | 模型接入 → 语音合成，训练标注 → TTS 拟人度听评 | 级联采用所选 TTS 模型的音色，MiniMax 使用 `voice_setting.voice_id`。端到端看实时模型配置。听评可从「本轮合成」选取历史快照，修改评语和音色标签不会改变通话 |

以上逐字追问和工具拦截适用于服务端级联链路。纯 OpenAI / 千问 Realtime 由模型依据提示直接出声，没有服务端业务工具执行权，无法逐字保证话术。

## 交互与架构实测

[整合 PR #2 后的验证与复测命令](docs/interaction-performance.md#局部保存与实时订阅)覆盖 SQLite 局部提交、SSE 投递和流式显示。32 个同角色连接下，状态帧和文字帧每批分别从 32 次编码降至 1 次，合计仍送达 64 帧。100 个会话、100 个任务的测试库中，无事件局部提交每次写入从 201 行降至 1–2 行。客户数据继续逐人过滤。中文入口 JS 和 CSS 压缩后合计 119,014 B，运营助手在首次使用时加载。本机 Whisper 默认复用一份模型权重和两路独立解码状态。

[话术轮换的新增实测](docs/interaction-performance.md#多条边界与引导话术)覆盖 1,024 条历史意图。下表的入口、检索与切换在追加话术分组后复测，滚动和受限链路按各行所列的条件测量。

从顶栏可直接打开**标注、评测、星图、轮次**。窄屏点搜索，或按 `Ctrl / ⌘ + K` 输入「标注」「评测」「本体」「轮次」后回车。多维标注聚焦一个分值按钮后，连续按 `4`、`5`、`3` 即可填三行。标注表单里的 `Ctrl / ⌘ + Enter` 保存标注，评估编辑框里同一组合键只试跑。回到原访问记录可继续编辑草稿。

| 同机验证项目 | 实测变化 | 限制 |
| --- | --- | --- |
| 中文入口 JS 和 CSS，gzip | 261,886 → 142,392 B，减少 45.6% | 英文词条另需 127,560 B，英文合计比基线多 8,066 B |
| 工作台检索，200 次 / 版 | P50 3.4 → 1.3 ms，P95 4.6 → 2.3 ms | 从输入事件到首条结果可测量 |
| 切换标注、评估、星图，60 次 / 版 | P50 17.3 → 18.3 ms，P95 42.9 → 36.6 ms | 预热后测量，最慢一次 44.9 → 88.6 ms |
| 实时字幕和会话，连续 60 次增量 | 每个视图写入滚动位置 60 → 2 次，上翻后停在 100 px | 属性写入次数不能换算为语音时延 |
| 受限链路，起始窗口 8192 → 2048 B | [独立网关](docs/benchmarks/iteration/media-isolated.json)峰值积压减少 75%。1450 ms 打断时停播控制 0.808 → 0.961 ms | 每组 3 次取中位数。快速消费者前 320 ms 吞吐下降 |
| [即时打断先发控制再写库](docs/interaction-performance.md#打断与同步写入) | 额外阻塞起话提交监听器 80 ms，两次对照的停播中位数分别为 83.5 → 1.0 ms、84.9 → 10.3 ms | 固定 2048 B 起步，测模拟网关收到指令，未测扬声器。起话和中断仍完整写入一笔事务 |

[复测命令、原始读数和验收条件](docs/interaction-performance.md) · [依赖检查](docs/benchmarks/topic-architecture.json) · [多维评分截图](docs/showcase/workspace-scores.png) · [星图联动截图](docs/showcase/workspace-graph.png)

### 从一轮对话看架构

| 过去容易重复或互相阻塞的工作 | 现在由谁负责 | 已有证据与限制 |
| --- | --- | --- |
| 多个候选同时回复，可能混入共享历史或重复执行工具 | [模型仲裁](server/modelRace.ts)只选择一条交付路径，[轮次运行时](server/runtime.ts)负责状态与业务执行。工具、审批等受限场景保留原路径 | [路由测试](tests/model-race.test.ts)覆盖选择和取消。并行会增加请求与费用，尚未证明回答准确率提升 |
| 等待整段回复才有声音，打断时旧音频仍在排队 | [语音交付](server/turnVoice.ts)控制可用短语，[SIM 播放](server/simPlayback.ts)维护顺序，[流控 SDK](sdk/media-flow/)按终端消费回执调整在途量。实时线路可增量交付 PCM | [回环实验](docs/streaming-runtime.md)中首次可读 593.141 → 5.269 ms，全部读完 593.150 → 616.503 ms。[渐进窗口](docs/compute-windows.md)在指定弱网下峰值 8192 → 2048 B，快速消费器起步吞吐有代价 |
| 打开工作台就加载全部工具结果 | 默认摘要与按需详情分开，预取来源、状态和实际调用可按轮次查看 | [工具负载实验](docs/tool-memory.md)中，100 个 128 KiB 结果及其事件，完整状态 26,281,572 B，摘要 69,572 B。单条详情仍能读回原值 |
| 路由、搜索、消息流和图表相互触发刷新 | [搜索状态](web/WorkspaceSearch.tsx)独立，菜单只看相关数据。[实时跟随](web/useLiveMotion.ts)复用尺寸观察，性能曲线按样本和时间窗缓存。星图并行读文档和关系，两份到齐才可操作 | [检查](docs/interaction-performance.md#架构复查)覆盖 423 个生产 JS/TS 模块，未见依赖违规或环。仍有 10 个千行以上的 Web 模块，会话、证据导入和模型配置值得继续拆分 |

不同实验使用各自的历史版本和输入条件。无法用局部倍率推算整体提速 100 倍。真实 SIM 线路的首声、打断后残余播放、长通话内存及运营人员的处理效率仍需实测。

## 轮次调试和 SIM 接入

[并行模型、计算窗口与语音下行](docs/compute-windows.md) · [高频问题与反向统计](docs/frequency.md)

在「智能体」指定主模型，可再选一至两个备选。主模型优先窗口填 0 就采用首个可用回复。SIM 终端设为纯端到端时，自动接待只走指定实时模型。支持流控的级联线路可分别配置合成字数与起始发送额度。轮次详情展示每路的选择结果与逐段合成记录。

[增量语音与性能实测](docs/streaming-runtime.md) · [路由加载对照](docs/route-loading.md) · [代码审查与轮次编排](docs/quality-review.md) · [会话背景与候选策略](docs/session-brief.md) · [自适应推拉流与 OpenTelemetry](docs/streaming-performance.md) · [弱网对照](docs/media-benchmark.md)

新建会话可以带入开场背景，限定受理意图。在「实时会话 → 候选策略」预演下一句，再用隔离分支继续联调。「系统 APM」按周期显示首帧、工具、积压和停播，可从曲线定位同期轮次。

[架构与操作手册](docs/architecture-loop.md) · [历史分支与状态注入](docs/turn-runtime.md) · [Linux SIM 网关](docs/sim.md) · [千问与 OpenAI Realtime](docs/realtime.md) · [MiniMax 与级联语音](docs/models.md) · [HTTP 与只读 SQL](docs/connectors.md) · [工具内存实测](docs/tool-memory.md)

先从「链路追踪 → 轮次观测」打开一条原话，查看预取和实际工具调用，点「分支调试」覆盖沙盒状态，继续提问。已有分支也能再次分叉。需要接听和拨号时，在「语音交互 → SIM 终端」选择已授权的实体网关。个人大盘可添加 Tvoice P95 和预取复用率，点击回到对应样本。

## 快速开始

文字演示只需 **Node.js 22.16 或更高版本** 和 npm。以下命令适用于 macOS 和 Linux，首次启动关闭 Ollama 探测，使用内置规则和示例订单，无需 API 密钥。

```sh
git clone https://github.com/g5n-dev/ServiceCat.git
cd ServiceCat
npm ci
SERVICECAT_DETECT=0 npm run dev
```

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
| 先核对依赖，再执行业务 | 待审分支可以预览，已执行的端侧动作走回执复核。查看或标注会话不会重放操作。[审批流程](docs/human-review.md) |
| 先用同一批样本验证改动 | 回放对比后检查门禁、审批和发布记录。这里的 A/B 是离线比较，线上效果另行观测。[策略上线](docs/strategy-workflow.md) |

[详细设计说明](docs/design.md) · [工作台导航](docs/navigation.md) · [企业接入](docs/connectors.md) · [模型与语音](docs/models.md)

## 人工审批

客户要求撤单时，管理员可以核对原话、订单和后续步骤。**点击分支只预览影响，确认后才提交。** 如果端侧已经完成操作，可登记回执，交由管理员复核。审核结果决定后续任务是否继续，服务端不会重新执行这笔撤单。

![访客查物流后申请撤单，管理员预览审批分支并批准，访客收到回执](docs/showcase/approval.gif)

[分支图大图](docs/showcase/branches.png) · [访客回执](docs/showcase/result.png) · [审批与沙箱探索](docs/human-review.md) · [端侧回执协议](sdk/action-receipts.md)

## 工作台

[问题与调用排行](docs/frequency.md)支持按工具反查高频问题，从问法查看相关工具、预取和模型，并能打开原始轮次。

| **知识星图** · 从实体追溯知识来源 | **会话对比** · 按轮次或原话对齐 2–4 段会话 |
| --- | --- |
| [![知识星图](docs/screenshots/knowledge-map.png)](docs/knowledge.md) | [![多会话对比](docs/screenshots/session-compare.png)](docs/quality.md#多会话对比) |
| **分层评测** · 按已有证据计算指标 | **策略对比** · 用同一批样本核对变化 |
| [![分层评测](docs/screenshots/evidence.png)](docs/evidence.md) | [![策略对比](docs/screenshots/policy-comparison.png)](docs/strategy-workflow.md) |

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
| [附加任务评测](docs/showcase/task-review.png) | 目标、预期与实际工具序列、终态和逐轮 Tvoice | 参考 τ-bench / τ²-bench 的任务判定思路。人工核实终态，证据不足保留未知 |
| [附加 TTS 听评](docs/showcase/tts-review.png) | 录音指纹或编号、音色、合成文本、五维评分、缺陷和混音条件 | 原声与八种环境切换试听，音频留在本机，按条件保留不同评审记录 |

标准答案、单条评分、偏好、排序和多维评分可以按需生成 1–3 条 AI 候选，点选采用，再单独保存。生成会向所选模型发送原话，生成理由还会发送待评回复。任务评测按实际派发顺序核对工具，未执行的预取单列。Tvoice 从 SIM 语音段结束计到云端首块下行音频写完，缺测导出 `null`。

管理员可预览并下载 JSONL。工作台负责采样、标注和导出，模型权重训练由外部训练器完成。[标注指南](docs/training.md) · [查看这条 JSONL](docs/examples/trajectory.jsonl) · [标注详情](docs/screenshots/trajectory-summary.png)

## 性能实测

本轮 Linux 实测见[交互、语音与消歧](docs/interaction-performance.md)。下表保留历史机器上的业务吞吐基线。

### 历史业务请求压测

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

[测量方法与复跑命令](docs/benchmarks/README.md) · [18 组原始结果](docs/benchmarks/local.json) · [历史长会话测试](docs/performance-2026-12-15.md)

## 架构与验证

| 模块 | 职责 |
| --- | --- |
| [React 工作台](web/) | 客户入口、坐席收件箱、运营配置、评测和链路图 |
| [TypeScript 服务](server/) | 身份与租户、语义打断、意图路由、知识召回、模型调用、审批、SQLite 与 SSE |
| [Rust 语音服务](voice/) | PCM 重采样、语音活动检测、分段、Whisper 转写、系统语音合成和录音分析 |
| [接入工具](sdk/) | 评测数据采集、目录同步、操作回执和运营助手 |

### 验证结果

`PW_CHANNEL=chromium npm run verify:iteration` 串行运行架构检查、生产构建、八组性能对照、停播阻塞测试、Node 测试和指定 Chromium 回归。工作台版本 Node 通过 1,077 项，跳过 11 项可选语音与 Ollama 集成。选测的 145 项 Chromium 用例全部通过。话术分组版 1,082 项 Node 和 148 项 Chromium 用例通过，持续弱网停播一项超限，随后修复并加测了阻塞场景。结果按次写到 `artifacts/iteration.*`。[本轮结果和已知限制](docs/interaction-performance.md#复测)

#### 早期版本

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
