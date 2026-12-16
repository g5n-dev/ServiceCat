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
  <a href="#快速开始"><b>快速开始</b></a>　·　<a href="#人工审批">人工审批</a>　·　<a href="#工作台">工作台</a>　·　<a href="#性能实测">性能实测</a>　·　<a href="docs/guide.md">完整手册</a>
</p>

![语音查单实录，字幕随说话更新，识别到订单查询后显示订单状态卡片](docs/showcase/voice.gif)

<p align="center"><sub>Chrome 实录 · 合成中文录音通过虚拟麦克风输入 · 本机 Whisper 识别 · 示例订单 · GIF 无声</sub></p>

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

## 人工审批

客户要求撤单时，管理员可以核对原话、订单和后续步骤。**点击分支只预览影响，确认后才提交。** 如果端侧已经完成操作，可登记回执，交由管理员复核。审核结果决定后续任务是否继续，服务端不会重新执行这笔撤单。

![访客查物流后申请撤单，管理员预览审批分支并批准，访客收到回执](docs/showcase/approval.gif)

[分支图大图](docs/showcase/branches.png) · [访客回执](docs/showcase/result.png) · [审批与沙箱探索](docs/human-review.md) · [端侧回执协议](sdk/action-receipts.md)

## 工作台

| **知识星图** · 从实体追溯知识来源 | **会话对比** · 按轮次或原话对齐 2–4 段会话 |
| --- | --- |
| [![知识星图](docs/screenshots/knowledge-map.png)](docs/knowledge.md) | [![多会话对比](docs/screenshots/session-compare.png)](docs/quality.md#多会话对比) |
| **分层评测** · 按已有证据计算指标 | **策略对比** · 用同一批样本核对变化 |
| [![分层评测](docs/screenshots/evidence.png)](docs/evidence.md) | [![策略对比](docs/screenshots/policy-comparison.png)](docs/strategy-workflow.md) |

- **接待与转人工**　语音和文字共享意图规则。可配置父子意图、优先级、等待话术，以及声学和语义联合打断。[打断策略](docs/agent-evolution.md) · [卡片设计](docs/screenshots/cards.png)
- **复盘与标注**　会话 APM 串起识别、意图、模型和工具调用。将异常轮次收录为 Badcase，分发给员工独立标注，分歧交给人工裁决。[轮次复核](docs/quality.md) · [标注统计](docs/quality.md#标注统计)
- **训练数据**　从会话轮次编写标准答案、比较回复、评价多轮轨迹。可调用模型采样并逐条打分，按 SFT、奖励模型、DPO、PPO-RLHF 或 GRPO 导出 JSONL。[标注指南与样例](docs/training.md)
- **评测与发布**　导入录音、CSV、JSON 或日志。有音频可测停顿和重叠，有转写与调用日志可进一步定位错误。运行策略支持离线 A/B 回放、可配置门禁、审批、发布和复验。[评测 SDK](sdk/README.md) · [版本与回滚](docs/strategy-workflow.md)
- **团队与接入**　租户分别管理账号、模型、会话和知识。按功能、租户和模型核对 Token 用量，区分实报和估算。界面支持简体中文与英文。[角色大盘](docs/dashboard.md) · [SCIM 2.0 用户同步](docs/employee-directory.md) · [HTTP、MCP 与 A2A](docs/connectors.md)

## 性能实测

2026-12-16 · Apple M2 Pro · 10 核 · 32 GiB · macOS 26.3 · Node.js 25.8.0

每个场景独立运行三轮，下表取各项指标的三轮中位数。HTTP 客户端与服务端分进程运行，每轮 400 个会话，使用本机 SQLite、规则和模拟订单。表中只计正式消息请求，不含大模型推理或语音处理。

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

```sh
npm run verify:architecture
npm run build
npm test
npm run e2e -- tests/approval-dag.spec.ts tests/ui-operations-chain.spec.ts
```

浏览器测试默认使用 Chrome。语音和本机模型集成测试另需相应服务。[验证说明](docs/verification.md) · [功能验收](docs/acceptance.md) · [工作台导航](docs/navigation.md)

> 服务默认仅监听本机。订单、物流和电话场景使用演示数据或仿真。对接真实业务前请先在沙盒验证工具权限、审批条件和失败处理。请勿提交 `.data/`、模型密钥或真实客户资料。
