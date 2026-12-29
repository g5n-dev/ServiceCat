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
  <br><sub><a href="#知识检索与话轮观测">知识检索与话轮观测</a>　·　<a href="docs/metrics.md">11 层评测 · 43 项指标</a>　·　<a href="docs/training.md">8 种训练标注 · 2 项附加评测 · 12 种 JSONL 格式</a>　·　<a href="docs/guide.md">完整手册</a></sub>
</p>

<picture>
  <source media="(prefers-reduced-motion: reduce), (forced-colors: active)" srcset="docs/showcase/voice-result.png">
  <img src="docs/showcase/voice.gif" alt="语音查单实录，字幕随说话更新，识别到订单查询后显示订单状态卡片">
</picture>

<p align="center"><sub>Chrome 实录 · 合成中文录音通过虚拟麦克风输入 · 本机 Whisper 识别 · 示例订单 · GIF 无声</sub></p>

## 从运营概览找到一条会话

打开[运营概览](http://127.0.0.1:4318/studio#overview)，选一个会话渠道，再点趋势图里消息最多的时段。下方的会话列表和服务质量会跟着筛选。打开一条会话核对原话，浏览器后退可以回到刚才的选择。

[![运营概览中的指标、会话趋势、渠道分布、近期会话和服务质量](docs/showcase/workspace-overview.png)](docs/dashboard.md)

- 点「分时明细」核对数值，或导出仅含时间和计数的 CSV。已有个人布局继续生效，管理员可在「自定义指标」里选「模型监控布局」。
- 按 `⌘ K` 或 `Ctrl K` 搜索工作台。在实时会话中按 `/` 搜原话，在输入框按 `⌘ /` 或 `Ctrl /` 插入快捷回复，确认后再发送。
- 悬停、拖动或用方向键调整滑杆，浮签会跟随滑块显示当前值和单位。按 `Esc` 可单独收起浮签。

[会话工作台](docs/showcase/workspace-inbox.png) · [图表与筛选范围](docs/dashboard.md#会话趋势和渠道) · [滑杆示例](docs/showcase/slider-tooltip.png) · [组件、快捷键和验证方法](docs/workspace-ui.md)

### 客户改口后，系统查了哪一单？

在实时会话里输入「查订单 SC20260518」，先别发送。把内容改成「查物流 SC20260519」，预判栏会标出意图变化和更正的单号。发送后，锁定的意图留在原位。下方齿轮随流程推进，走到条件节点时，槽位轨迹会对准实际核对的字段。

[![回放中从订单查询切换到物流查询，订单号从 SC20260518 更正为 SC20260519](docs/screenshots/dialogue-replay.png)](docs/showcase/dialogue.mp4)

[播放无声演示](docs/showcase/dialogue.mp4) · [齿轮与槽位特写](docs/showcase/intent-dials.mp4) · [逐步操作与验收](docs/dialogue-replay.md) · [本轮分析](docs/screenshots/dialogue-analysis.png) · [浅色知识星图](docs/screenshots/knowledge-map.png)

运行 `npm run demo:dialogue -- --play`，在本机 Chrome 自动回放独立样例。去掉 `-- --play` 可直接进入工作台。关闭示例窗口后自动清理临时数据。

运行 `npm run demo:dialogue -- --nested --play`，看[同一句话里的四项请求](docs/showcase/intent-schedule.mp4)。客户先问了营业时间，系统先查订单。改址等待审批时，独立的营业时间查询可以先完成，物流查询继续等改址。点[调度下方的等待原因](docs/screenshots/dialogue-schedule.png)，可以直接回到改址等待审批的那一步。在[本轮调度](docs/screenshots/dialogue-schedule-replay.png)里，还能分别核对原话、规划和实际分派顺序。

点「分析本轮」核对首次预判、补槽、分支和实际回执。点原话里的订单号能[定位对应槽位](docs/screenshots/dialogue-slot.png)，也能在[手机上切换同轮诉求](docs/screenshots/dialogue-mobile.png)。点产品名可以查看关联知识。回放只读，动效和原文标记可分别关闭。

### 看清改了哪里，确认操作结果

发布提示词前，先对照两行文字。**琥珀色虚线**标出原文，**主题色实线**标出改后内容。下面的实录里，「进度」改成「物流」，「当前」改成「运输」。会话和分支对比也沿用这套标记。

<picture>
  <source media="(prefers-reduced-motion: reduce), (forced-colors: active)" srcset="docs/showcase/prompt-feedback.png">
  <img src="docs/showcase/prompt-feedback.gif" width="724" alt="发布物流助手提示词，核对两处改动，确认发布，等待成功回执">
</picture>

- **定位**　悬停或用键盘聚焦大盘指标，数字下沿扫过一道光。搜索原话时，命中词保留下划线，当前消息短暂高亮。
- **提交**　按下主按钮，图标轻摆、粒子散开。流光持续时请求仍在处理中，看到成功回执才算完成。校验失败时保留错误文本，按钮位置不变。
- **账户**　右上角的[猫耳和耳麦](docs/showcase/profile-accessory.png)贴在账户头像上，跟随客服喵配色。悬停或用 Tab 聚焦时，猫耳依次轻动。左边的客服喵可以单独打开助手。

<picture>
  <source media="(prefers-reduced-motion: reduce), (forced-colors: active)" srcset="docs/showcase/profile-accessory.png">
  <img src="docs/showcase/profile-accessory.gif" width="231" alt="助手跟随指针探头，账户头像的猫耳和耳麦依次轻动">
</picture>

系统开启「减少动态效果」或强制颜色时，可通过文字、图标和线型辨认状态。[查看静态对照图](docs/showcase/prompt-feedback.png) · [动效与键盘操作](docs/workspace-ui.md#动效与差异高亮)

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
| 核对音色 | 模型接入 → 语音合成，训练标注 → TTS 拟人度听评 | 工作区合成使用所选 TTS 模型的音色，MiniMax 使用 `voice_setting.voice_id`。直接播放的模型原声看实时模型配置。听评可从「本轮合成」选取历史快照，修改评语和音色标签不会改变通话 |

以上逐字追问和工具拦截适用于工作区处理的回复。OpenAI 或千问 Realtime 直接生成语音时，模型按提示组织措辞，没有业务工具执行权，无法逐字保证话术。

## 交互与架构实测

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
| 多个候选同时回复，可能混入共享历史或重复执行工具 | [文本模型仲裁](server/modelRace.ts)只选择一条交付路径，[轮次运行时](server/runtime.ts)负责状态与业务执行。工具、审批等受限场景保留原路径 | [路由测试](tests/model-race.test.ts)覆盖选择和取消。并行会增加请求与费用，尚未证明回答准确率提升 |
| 等待整段回复才有声音，打断时旧音频仍在排队 | [语音交付](server/turnVoice.ts)控制可用短语，[终端播放队列](server/simPlayback.ts)维护顺序，[流控 SDK](sdk/media-flow/)按终端消费回执调整在途量。实时线路可增量交付 PCM | [回环实验](docs/streaming-runtime.md)中首次可读 593.141 → 5.269 ms，全部读完 593.150 → 616.503 ms。[渐进窗口](docs/compute-windows.md)在指定弱网下峰值 8192 → 2048 B，快速消费器起步吞吐有代价 |
| 词法命中掩盖更相关的语义结果，或把关联文章当作确定答案 | [本地检索](server/knowledgeRecall.ts)合并词法与向量候选并重排。[内存向量索引](server/vectorIndex.ts)按稀疏度选择倒排或直接打分，[图谱索引](server/knowledgeGraph.ts)最多扩展两跳。[交付检查](server/taskReply.ts)复核发布版本，复用历史时重新核对图谱依据与外部答复有效期 | [检索对照](docs/knowledge-rag-benchmark.md)分别报告前五命中与 P95 延迟。[回归测试](tests/knowledge-rag.test.ts)覆盖型号、暂停、撤回和候选截断 |
| 打开工作台就加载全部工具结果 | 默认摘要与按需详情分开，预取来源、状态和实际调用可按轮次查看 | [工具负载实验](docs/tool-memory.md)中，100 个 128 KiB 结果及其事件，完整状态 26,281,572 B，摘要 69,572 B。单条详情仍能读回原值 |
| 路由、搜索、消息流和图表相互触发刷新 | [搜索状态](web/WorkspaceSearch.tsx)独立，菜单只看相关数据。[实时跟随](web/useLiveMotion.ts)复用尺寸观察，性能曲线按样本和时间窗缓存。星图并行读文档和关系，两份到齐才可操作 | [依赖检查](scripts/architecture.ts)覆盖静态导入、懒加载、类型引用和 Worker。运行 `npm run verify:architecture` 可查看依赖环和千行以上的模块 |

不同实验使用各自的历史版本和输入条件。无法用局部倍率推算整体提速 100 倍。实际终端的首声延迟、打断后残余播放、长通话内存及运营人员的处理效率仍需实测。

## 语音接入与轮次调试

- **浏览器**　在「语音交互」中用麦克风对话或进行电话仿真。浏览器负责录音和播放，无需 SIM 卡。
- **访客咨询**　`/chat` 默认使用三段式级联。开启[访客实时语音与意图预判](docs/guest-voice.md)后可切换混合语音和端到端实时语音。实时模型负责转写，工作区统一处理查单、改口和审批。
- **外接语音终端**　设备按[网关协议](docs/sim.md#协议与排查)接入，云端按租户、设备和通话定向回复。自有终端需实现鉴权、呼叫控制、双向音频和播放回执。
- **蜂窝电话**　[Linux 参考网关](sdk/sim/)通过 AT 串口控制带 SIM 卡的语音模块，通过 USB/ALSA 传输通话音频。管理员在「语音交互 → 语音终端」选择设备，接听来电或拨打云端和网关均已授权的号码。

**每台外接终端只选一个主引擎。** 在「语音终端 → 调整语音路径」选择级联或端到端，部署时用 `primary` 指定。两种方式都使用 Node.js 内嵌的 [Rust/WASM 话轮引擎](docs/voice-pipeline.md)，每通电话只有一个播放队列。

### 级联 · 由工作区组织回复

ASR 识别语音，工作区处理意图、工具与审批。回复文本先进入播放队列，出队时才调用 TTS。各阶段可独立配置，符合条件的回复能按短语分段交付。

![终端语音经 ASR 转写，工作区处理意图与工具调用。回复文本进入播放队列，出队后由 TTS 合成并发往终端](docs/design/voice-cascade-zh.svg)

### 端到端 · 由实时语音模型直接处理音频

千问或 OpenAI Realtime 可以直接返回语音。开启受控路由后，工作区可注入已核实的只读结果，或接收模型的转写终稿，接手本轮业务处理并用 TTS 回复。交接复用转写，免去第二次 ASR。

![端到端模型直接接收终端音频，获准的原声进入播放队列。受控模式下可注入只读结果或将转写终稿交给工作区](docs/design/voice-realtime-zh.svg)

### 可选处理与轮次调试

- **转写复核**　任一主引擎都可单独指定 `observerProvider` 接收音频并转写。需额外授权，结果只用于比较，服务商可能计费。
- **文本模型候选**　在「智能体」给主模型增加一至两个备选，只在符合条件的工作区对话中选一份回复。主模型优先窗口填 0 即采用首个可用结果。
- **实时问候候选**　仅在级联中按需开启 `greetingCandidate`，兼容旧值 `parallel`。工作区 ASR 判明意图前，实时服务就可能收到整段音频。即便是查单等非问候请求，也可能产生额外费用。只有通过校验的问候才可采用候选语音。

打断先停旧音频，已提交的历史保留，新话段可立即上传。迟到的转写只补原轮，轮次详情分开展示控制信号、被打断的生成片段和终端回执。

[文本模型选择、计算窗口与语音下行](docs/compute-windows.md) · [高频问题与反向统计](docs/frequency.md)

[增量语音与性能实测](docs/streaming-runtime.md) · [路由加载对照](docs/route-loading.md) · [代码审查与轮次编排](docs/quality-review.md) · [会话背景与候选策略](docs/session-brief.md) · [自适应推拉流与 OpenTelemetry](docs/streaming-performance.md) · [弱网对照](docs/media-benchmark.md)

新建会话可以带入开场背景，限定受理意图。在「实时会话 → 候选策略」预演下一句，再用隔离分支继续联调。「系统 APM」按周期显示首帧、工具、积压和停播，可从曲线定位同期轮次。

[架构与操作手册](docs/architecture-loop.md) · [历史分支与状态注入](docs/turn-runtime.md) · [终端协议与 Linux 蜂窝网关](docs/sim.md) · [千问与 OpenAI Realtime](docs/realtime.md) · [MiniMax 与级联语音](docs/models.md) · [HTTP 与只读 SQL](docs/connectors.md) · [工具内存实测](docs/tool-memory.md)

先从「链路追踪 → 轮次观测」打开一条原话，查看预取和实际工具调用，点「分支调试」覆盖沙盒状态，继续提问。已有分支也能再次分叉。个人大盘可添加 Tvoice P95 和预取复用率，点击回到对应样本。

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

![客户、坐席与语音终端接入 Node.js 运行时。内嵌的 Rust/WASM 引擎控制终端话轮，独立的本机 Rust 服务处理音频，业务流程由工具、模型、知识与数据服务支持](docs/design/runtime-zh.svg)

[高清 PNG](docs/design/runtime-zh.png)

[TypeScript 服务](server/simCapture.ts)对终端上传的音频检测起话并分段。Node.js 通过 [voiceControl.ts](server/voiceControl.ts) 加载 `voice/pipeline.wasm`，把状态、事件和计数以整数传给话轮引擎。浏览器接入工作区 ASR 时，麦克风音频由独立的[本机 Rust 音频服务](voice/src/audio.rs)分段。

| 设计决策 | 在工作台中如何体现 |
| --- | --- |
| 客户、坐席、运营、管理员分开 | 客户只看自己的咨询，坐席看等待队列，运营看意图和任务，管理员看接入、用量及审批。[角色大盘](docs/dashboard.md) |
| 声学信号与语义联合判断 | 终端起话时可先暂停。主转写确认是附和时恢复，确认停止或新诉求时打断。[打断策略](docs/agent-evolution.md) |
| 呼入与呼出仿真 | 呼入由客户先说，呼出先说明来意并确认是否方便。可为呼入、呼出开场和确认后分别配置自适应底噪、打断方式和词表。[配置示例](docs/guide.md#呼入呼出和自适应打断) |
| 先核对依赖，再执行业务 | 待审分支可以预览，已执行的端侧动作走回执复核。查看或标注会话不会重放操作。[审批流程](docs/human-review.md) |
| 先用同一批样本验证改动 | 回放对比后检查门禁、审批和发布记录。这里的 A/B 是离线比较，线上效果另行观测。[策略上线](docs/strategy-workflow.md) |

[详细设计说明](docs/design.md) · [工作台导航](docs/navigation.md) · [企业接入](docs/connectors.md) · [模型与语音](docs/models.md)

## 人工审批

客户要求撤单时，管理员可以核对原话、订单和后续步骤。**点击分支只预览影响，确认后才提交。** 如果端侧已经完成操作，可登记回执，交由管理员复核。审核结果决定后续任务是否继续，服务端不会重新执行这笔撤单。

<picture>
  <source media="(prefers-reduced-motion: reduce), (forced-colors: active)" srcset="docs/showcase/result.png">
  <img src="docs/showcase/approval.gif" alt="访客查物流后申请撤单，管理员预览审批分支并批准，访客收到回执">
</picture>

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

[问题与调用排行](docs/frequency.md)支持按工具反查高频问题，从问法查看相关工具、预取和模型，并能打开原始轮次。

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

### 知识检索与话轮观测

1. **检查召回。** 在[企业知识](http://127.0.0.1:4318/studio#knowledge)发布文档，用「知识星图」把客户常说的别名通过「同义」或「引用」关联到文档。在「检索测试」输入原话，查看词法与向量两路的名次、图谱路径、重排分和各阶段耗时。[跟做一个别名示例](docs/knowledge-rag.md)
2. **核对实际答复。** 在[轮次观测](http://127.0.0.1:4318/studio#quality?tab=metrics)选中原话，在「工具与预取」展开 `knowledge.query`，核对实际采用的文档版本。仅凭图谱自动答复时，必须精确匹配人工实体，路径只含引用或同义关系，且没有歧义或截断。
3. **定位停顿和打断。** 在「[话轮编排](docs/turn-orchestration.md)」按 Interrupt（中断）、No response（无响应）、None（附和，无需新回复）或 Yield（已提交回复或转交人工）筛选。点开轮次可查来源、时点和兜底情况。判断终端是否播放要看设备回执。

**核验多问答复。** 客户同时问退款时限和退货运费时，在「检索测试」粘贴候选回复，逐项查看覆盖情况、支持原句和相悖条款。点击证据可追溯发布版本、章节和跨文档路径。企业可在「知识星图」给订单号和产品型号定义不同的识别规则。[按客服场景配置与验收](docs/customer-rag.md)

**外部知识源默认关闭。** 按租户配置 [腾讯 ima、Dify 或 HTTP](docs/knowledge-providers.md) 后，运营或管理员可勾选「同时查询外部知识库」。ima 高亮片段仅供人工检索和重排。允许 Dify 或 HTTP 参与客户答复，还需在 `knowledge-rerank.json` 中指定允许的来源、独立重排服务、最低分和领先分差。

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
  <a href="docs/training.md"><picture><source media="(prefers-reduced-motion: reduce), (forced-colors: active)" srcset="docs/screenshots/trajectory-summary.png"><img src="docs/showcase/trajectory.gif" width="610" alt="逐轮复核改址咨询，定位第二轮上下文错误，补充建议并保存为部分解决"></picture></a><br>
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

标准答案、单条评分、偏好、排序和多维评分可以按需生成 1–3 条 AI 候选，点选采用，再单独保存。生成会向所选模型发送原话，生成理由还会发送待评回复。任务评测按实际派发顺序核对工具，未执行的预取单列。外接终端的 Tvoice 从服务端确认话段结束计到写完首块下行音频，不含终端播放延迟，缺测导出 `null`。

管理员可预览并下载 JSONL。工作台负责采样、标注和导出，模型权重训练由外部训练器完成。[标注指南](docs/training.md) · [查看这条 JSONL](docs/examples/trajectory.jsonl) · [标注详情](docs/screenshots/trajectory-summary.png)

## 性能实测

本轮 Linux 实测见[交互、语音与消歧](docs/interaction-performance.md)。下表保留历史机器上的业务吞吐基线。

### 历史业务请求压测

2026-12-16 · Apple M2 Pro · 10 核 · 32 GiB · macOS 26.3 · Node.js 25.8.0

每个场景独立运行三轮，下表取各项指标的三轮中位数。HTTP 客户端与服务端分进程运行，每轮 400 个会话，使用本机 SQLite、规则和模拟订单。表中只计正式消息请求，不含大模型推理或语音处理。

![查单并发从 1 到 64 的吞吐和 P95 延迟](docs/design/order-load-zh.svg)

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
| [TypeScript 服务](server/) | 身份与租户、终端音频分段、语义分类、播放队列、意图路由、知识召回、模型调用、审批、SQLite 与 SSE |
| [Rust/WASM 话轮引擎](voice/src/pipeline.rs) | `step` 推进终端话轮状态，`admit` 判定新请求能否启动或排队，`resolve_speech` 根据策略和语音信号决定继续、暂停、恢复或打断 |
| [本机 Rust 音频服务](voice/) | 独立进程。处理浏览器 PCM 重采样、语音活动检测与分段，按需提供 Whisper 转写、系统语音合成和录音分析 |
| [接入工具](sdk/) | 评测数据采集、目录同步、操作回执和运营助手 |

### 验证结果

在包含完整 Git 历史的仓库中安装依赖和 Chromium，然后运行 `PW_CHANNEL=chromium SERVICECAT_DETECT=0 npm run verify:iteration`。脚本依次检查模块依赖、生产构建、性能预算、Node 测试和指定的浏览器场景，报告保存在 `artifacts/iteration.*`。

#### 分支合入前的验证记录 · `harness/ontology-ten-rounds`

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

[语音架构与 Pipecat 对照](docs/pipecat-comparison.md) · [打断与索引复测](docs/voice-control-benchmark.md) · [检索质量与延迟](docs/knowledge-rag-benchmark.md) · [交互和弱网复测](docs/interaction-performance.md) · [历史验证记录](docs/benchmarks/verification.json)

浏览器测试默认使用 Chrome。语音和本机模型集成测试另需相应服务。[验证说明](docs/verification.md) · [功能验收](docs/acceptance.md) · [工作台导航](docs/navigation.md)

> 服务默认仅监听本机。演示使用示例订单、模拟物流和电话仿真。接入蜂窝网关后，实际通话可能产生费用。对接真实业务前请先在沙盒验证工具权限、审批条件和失败处理。请勿提交 `.data/`、模型密钥或真实客户资料。
