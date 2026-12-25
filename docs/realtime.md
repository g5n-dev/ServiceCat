# 外接语音终端的引擎选择与仲裁

管理员在[语音交互 → 语音终端](http://127.0.0.1:4318/studio#voice?tab=devices)为已绑定设备选择获准的引擎。自有终端与 [Linux 蜂窝网关](sim.md)使用相同的[网关协议](sim.md#协议与排查)。切换引擎时，设备继续使用原有的通话控制和音频接口。浏览器麦克风与电话仿真使用[工作区语音配置](models.md)，不受设备的 `engine` 设置影响。

设备选级联或端到端作为主链路。`parallel` 是级联加实时问候候选的兼容预设。若只需要对照转写，可在部署绑定增加 `"observerProvider": "dashscope"` 或 `"observerProvider": "openai"`。这会将原始语音额外传给所选服务商，默认关闭。要在服务商允许单独转写且已授权并配置密钥时使用。旁路没有生成权。详见[并行工作和打断控制](voice-pipeline.md)。

工作区的[并行对话模型](compute-windows.md)只作用于获选的级联路径或普通文字会话。设备设为纯端到端时不会额外调用这些模型。

## 先选路径

[语音帧管线与时序图](voice-pipeline.md)介绍提前生成、改口取消、引导确认及回退。设备的 `realtimeRouting` 由部署端设置，只在 `engine` 为 `realtime` 时生效。

| 目标 | 设置 | 能力与代价 |
| --- | --- | --- |
| 处理业务、核验客户信息、查单、人工审批 | `cascade` | 选定的 ASR 转写，统一会话运行时判断意图、调用工具或生成回答，工作区 TTS 下行。可组合百炼 ASR、工作区模型和 MiniMax TTS |
| 验证模型的自然对话、语气、发音 | `realtime` + `direct`（默认） | 上行话段交给一个音频模型，直接使用返回的语音，记录输入转写和回复。没有业务执行权，也不跑工作区话术、主题限制及工具策略。需要强约束时选择级联 |
| 复用实时转写、沿用工作区策略 | `realtime` + `intent` | 仅符合条件的问候由实时模型回复，其他输入直接进入工作区，免第二次 ASR。需工作区 TTS |
| 让核实结果影响模型本轮语音 | `realtime` + `guided` | 单笔订单或物流状态、符合条件的知识和接待话术可注入。改口、状态过期或引导未获确认时使用终稿进入工作区。需工作区 TTS |
| 评估简单问候的两路效果，同时保留业务流程 | `parallel` | 同一话段并行发给工作区 ASR 和实时服务，两路都可能计费。只有一份回复能进入下行队列。业务执行只发生在级联路径 |

模型端 WebSocket 和网关 WebSocket 是两条独立连接。设备长连接承载控制、上行 PCM 和下行音频。模型连接按话段隔离。协商了流控和 PCM24 的纯实时线路可以在用户说话时上传，在用户停顿后提交输入，收到第一块有效音频便能下发。双路候选依然要等仲裁，只有胜出的一路可播放。见[时序、开关与实测](streaming-runtime.md)。

## 注入配置

外部接口使用 `wss://`。请用凭据系统向服务进程注入真实值，示例中的占位符均需替换。以下两组实时模型按需任选。密钥在服务进程内按提供商共享。设备令牌、会话和工作区 ASR/TTS 配置按租户隔离。如果不同租户需要独立的实时模型密钥或数据区域，请分别部署实例。

```sh
export SERVICECAT_REALTIME_URL='wss://api.openai.com/v1/realtime?model=gpt-realtime'
export SERVICECAT_REALTIME_KEY='<OpenAI API Key>'
export SERVICECAT_REALTIME_VOICE='marin'

export SERVICECAT_DASHSCOPE_REALTIME_URL='wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.5-omni-flash-realtime'
export SERVICECAT_DASHSCOPE_REALTIME_KEY='<百炼 API Key>'

export SERVICECAT_SIM_DEVICES='[{"tenant":"default","id":"front-01","agentId":"mia","token":"<独立随机设备令牌>","engine":"cascade","allowedEngines":["cascade","parallel","realtime"],"provider":"dashscope","arbitrationMs":350,"greetings":["您好","你好"],"allowDial":[],"autoAnswer":false}]'
```

- 按百炼控制台实际开通的区域、工作空间域名和模型 ID 填写 URL。选填 `SERVICECAT_DASHSCOPE_REALTIME_VOICE`，省略时使用服务默认音色。切换到 OpenAI 时修改设备的 `provider` 为 `openai`。仅在服务启动时读取设备注册表。管理员可在终端空闲或离线时切换授权模式和等待时间，重启后按环境配置恢复。
- 公网需要 TLS，开发测试允许本机回环 `ws://`。地址必须带 `?model=...`，禁止 URL 用户名、密码和片段。密钥通过 Authorization 请求头发送。生产环境仅配置受信任、获准接收音频的域名。设备页“已配置”只检查配置是否具备，无法证明云端余额、模型权限或协议版本。
- 设备令牌请按[网关手册](sim.md)逐台生成。测试前确认语音传输授权、允许的被叫号码和计费方式。坐席接管需要另外配置工作区 ASR 和 TTS。管理员切换模式须等本次通话结束。

## 模型接口

[协议适配器](../server/realtime.ts)等到 `session.updated` 再发送数据。使用手动提交，避免本地和服务端各切一次话段。模型收不到工作区工具或调用权限。

| 项目 | OpenAI Realtime GA | 阿里云百炼 Qwen Omni Realtime |
| --- | --- | --- |
| 消息 | `session.update` 使用 `type=realtime`、`output_modalities` | `modalities=["text","audio"]`，`turn_detection=null` |
| 输入 | 设备 16 kHz 单声道 PCM16 线性插值至 24 kHz，转写使用 `gpt-4o-mini-transcribe` | 16 kHz 单声道 PCM16，转写使用 `qwen3-asr-flash-realtime`。Qwen3-Omni 使用旧格式字段，Qwen3.5-Omni 使用 `audio.input.format` 与 `audio.output.format` |
| 历史 | 由 `historyLimit` 控制。直通默认 6，转写分流、只读注入与双路并行默认 0。从最近八条消息选出已提交的用户和助手原文，取最后 0 至 6 条，每条最多 600 个字符 | 逐话段，当前未注入历史消息。需要跨轮业务指代时使用级联 |
| 音频与文字 | `response.output_audio.delta`、`response.output_audio_transcript.*` | `response.audio.delta`、`response.audio_transcript.*` |
| 返回终端 | 24 kHz PCM16。有直通协议时复用原分块，其他情况封装为 WAV | 相同 |

单路空闲时，确认起话就建连，发送预留的起话帧和后续 20 ms 采集帧。千问使用 16 kHz，OpenAI 插值转换最多需要再等一帧。有前序识别排队或并行仲裁时先完成分段，再以约 100 ms 的块送入 `input_audio_buffer.append`。两条路径都在本地确认话段结束时发送一次 `input_audio_buffer.commit`。直通和并行随后请求生成。转写分流等待终稿。只读注入允许先准备候选，提供商回显引导后才能请求生成。转给工作区的输入无需等待音频模型完成回答。

协商 `flow-v1` 和 `pcm24-v1` 后，默认启用增量交付。直通模式且无需识别附和词时可先播后补转写。并行假设和要区分附和词的输入先等转写。模型回复须有有效音频、输出文字和成功的 `response.done` 才记录成功。迟到的输入转写只回填原消息，完成后最多保留两个待转写连接，每个最长 2 秒。缺少输入原文的关联回复不会成为下一轮历史。设置 `SERVICECAT_REALTIME_INCREMENTAL=0` 可在重启服务后退回整轮交付。未协商直通的设备继续使用 WAV。

握手上限 5 秒，整次请求上限 30 秒，输入 WAV 与单条 WebSocket 消息各限 1 MiB，最多接收 4096 帧，音频累计最多 4 MiB。增量单块解码后最多 64 KiB。未获准入前缓存超过 64 KiB 即淘汰，已进入模型队列时以 64/16 KiB 暂停和恢复读取，128 KiB 是队列硬上限。设备下行仍有独立额度。出错、取消或超限时关闭连接，界面不回传模型错误原文。

参考 [OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime/)、[百炼实时交互](https://help.aliyun.com/zh/model-studio/realtime)、[百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events)。兼容服务须支持表中消息、输入转写与 PCM 输出。只兼容 Chat Completions 的网关无法使用此路径。

## 轮次如何共享状态

设备模式在空闲时配置。候选拿到有限的文本副本，不能获取业务任务执行权。并行时工作区识别决定正式输入，候选等待期间有新消息、补槽状态或话题约束发生变化时重新判断。两路转写不一致、超时或供应商失败会交给级联处理。中断、坐席接管或断开连接会取消旧请求。端到端单路不自动换供应商。

在轮次详情查看「语音仲裁」。`caseInfo.voiceRouting` 保留选中路径、原因、送入实时模型的历史条数、各候选模型、状态和耗时。旧数据从 `voice.arbitrated` 事件读取。级联行的时间只覆盖识别与排队，实时行从仲裁器开始等待到该路可用或被放弃，增量模式不含已提前完成的上行和后续生成，二者可能重叠。仲裁耗时不含后续工具和播放。完整首帧口径见[流控与观测](streaming-performance.md)。候选的文字、音频或密钥不会复制进摘要。历史文字可能包含客户敏感信息，启用前确认接收方和用途。

## 并行仲裁及故障演练

1. [仲裁器](../server/simArbitration.ts)在可以采用实时回复时同时启动识别和候选语音。空问候清单、待补槽、处理中的回复或已启用的主题限制会先排除实时候选。工作区 ASR 决定是否有资格使用候选。在人工接管、待补参数、未结束回复、启用主题限制、命中规则或超出问候语清单时，保留工作区路径。
2. 仅对合格问候等待 `arbitrationMs`，从 ASR 完成后计算，允许 0–2000 ms。双方转写归一化后须一致，提交前再次检查业务条件。超时、失败或分歧都走级联。若主识别失败，不能拿未经核验的候选代替业务输入。
3. 在轮次详情查看 `voice.arbitrated` 的实际路径与原因，检查 `voice.failed`、`sim.downlink` 和 `sim.interrupted`。纯实时模式失败时停止本次呼叫，避免擅自把音频发往另一家服务。并行模式向两个服务发出数据后，即便最终取消也可能已计费。
4. 先在无外网的本地服务执行下列测试。实机验收时分别测试问候、查单、沉默、打断、拔网线、重新上线及两台设备同时通话。对照会话 ID、设备 ID、通话 ID，确认上一通电话没有向下一通播报。

```sh
node_modules/.bin/tsx --test tests/realtime-provider.test.ts tests/sim-realtime.test.ts tests/sim.test.ts
```

本地验证使用回环协议服务和占位数据，覆盖请求格式、晚到转写、竞争、取消及设备隔离。真实模型的可用性、语音质量、运营商回声和首帧分布需要独立验收。
