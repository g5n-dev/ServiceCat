# 外接语音终端的主引擎与回复控制

管理员在[语音交互 → 语音终端](http://127.0.0.1:4318/studio#voice?tab=devices)为已绑定设备选择获准的引擎。自有终端与 [Linux 蜂窝网关](sim.md)使用相同的[网关协议](sim.md#协议与排查)。切换引擎时，设备继续使用原有的通话控制和音频接口。浏览器麦克风与电话仿真使用[工作区语音配置](models.md)，不受设备主引擎设置影响。

## 先选主引擎

访客网页可单独开启[混合语音、原声和意图预判](guest-voice.md)。下面的设备配置仅适用于外接终端。

在「调整语音路径」里，每台设备的「主引擎」只选一项。[语音帧管线与时序图](voice-pipeline.md)分别说明两种架构的上传、生成和播放时点。

### 级联

设备绑定 `"primary":"cascade"`。工作区 ASR 确认输入，工作区处理意图、工具与审批，将回复文本放入播放队列，出队时调用 TTS。识别、对话和合成模型可独立配置，例如百炼 ASR、工作区对话模型和 MiniMax TTS。默认无需实时语音模型。

### 端到端

设备绑定 `"primary":"realtime"`。音频直接进入所选实时模型。`realtimeRouting` 由部署者设置，只在这条主链路上生效。

| 路由 | 谁决定回复 | 工作区参与方式 |
| --- | --- | --- |
| `direct`（默认） | 实时模型直接返回语音 | 本地保留起话、打断和播放控制。模型没有业务工具权限，工作区话术和主题限制不参与生成 |
| `intent` | 工作区校验转写终稿，符合条件的问候才允许实时模型回复 | 其他输入按终稿进入工作区，执行意图与业务策略，由 TTS 回复 |
| `guided` | 工作区可注入已核实的单笔订单、物流状态、知识或接待话术，模型确认引导后才可获准回复 | 改口、状态过期或引导未获确认时，使用有效终稿交给工作区处理并由 TTS 回复 |

`intent` 和 `guided` 需要工作区 TTS。交接时直接复用实时模型的转写终稿，不再调用工作区 ASR。涉及业务执行与审批的操作始终留在工作区。人工接管另需工作区 ASR。

### 限制原声候选等待时间

在 `SERVICECAT_SIM_DEVICES` 对应设备的绑定里设置 `hybridBudgetMs`，取 0 到 1500 的整数，单位为毫秒。省略时沿用原有仲裁时限。「语音终端」会显示已设置的混合预算。

- 从判尾开始计时，排队和识别耗时计入预算。级联问候还受 `arbitrationMs` 限制，两者取更早的截止时间。
- 预算为 0 时，级联跳过问候候选，实时 `intent` 和 `guided` 只取转写。正数预算用尽时，受控实时模式仍等待有效终稿并交给工作区。缺少有效终稿时不会提交业务。
- 这个值限制等候原声的时间。工作区工具、审批和 TTS 仍有各自的耗时。普通级联、`direct` 和独立的观察转写保持原有行为。

设备长连接承载通话控制、上行 PCM 和下行音频。与实时提供商的模型连接按话段隔离。协商流控和 PCM24 后，直通模式可在用户说话时上传，话段结束后提交输入，在允许早播时收到有效音频即可下发。见[时序、开关与实测](streaming-runtime.md)。

### 额外处理与费用

| 处理 | 何时参与 | 数据与权限 |
| --- | --- | --- |
| 服务端打断判断 | 两种主引擎均可按策略使用 | TypeScript 分段并提供语音信号，Node.js 内嵌的 Rust/WASM 引擎决定暂停、恢复或打断，无需额外发送音频 |
| 观察转写 | 部署端单独设置 `observerProvider` 为 `dashscope` 或 `openai`，默认关闭 | 需要获准向该服务商额外发送原始音频并确认费用。仅对照转写，结果记入 `voice.observed`，不生成回复、不改写业务状态 |
| [文本模型候选](compute-windows.md) | 工作区确需生成符合条件的低风险回复，且智能体已配置多模型 | 多个文本模型可分别收到上下文并计费。只采用一个结果。使用实时模型原声时无需这一步 |
| 实时问候候选 | 仅显式配置级联时可设 `"greetingCandidate":true`，旧协议值为 `parallel` | 工作区 ASR 与实时语音请求可以同时开始。**即使是查单等非问候内容，实时服务也可能在意图确认前收到整个话段并计费。** 仅合格问候可采用候选语音 |

额外处理各自授权。关闭实时问候候选后，已配置的观察转写仍然可能发送音频。若只允许发送给工作区 ASR，请设置 `"primary":"cascade"`，保持 `greetingCandidate` 关闭且不配置 `observerProvider`。

## 注入配置

外部接口使用 `wss://`。请用凭据系统向服务进程注入真实值，示例中的占位符均需替换。以下两组实时模型按需任选。密钥在服务进程内按提供商共享。设备令牌、会话和工作区 ASR/TTS 配置按租户隔离。如果不同租户需要独立的实时模型密钥或数据区域，请分别部署实例。

```sh
export SERVICECAT_REALTIME_URL='wss://api.openai.com/v1/realtime?model=gpt-realtime'
export SERVICECAT_REALTIME_KEY='<OpenAI API Key>'
export SERVICECAT_REALTIME_VOICE='marin'

export SERVICECAT_DASHSCOPE_REALTIME_URL='wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.5-omni-flash-realtime'
export SERVICECAT_DASHSCOPE_REALTIME_KEY='<百炼 API Key>'

export SERVICECAT_SIM_DEVICES='[{"tenant":"default","id":"front-01","agentId":"mia","token":"<独立随机设备令牌>","primary":"realtime","allowedEngines":["realtime"],"provider":"dashscope","realtimeRouting":"direct","allowDial":[],"autoAnswer":false}]'
```

- 示例固定使用千问端到端直通，不启用转写复核。更换主引擎或启用问候候选须按[设备绑定授权](sim.md#授权与切换)配置。
- 按百炼控制台实际开通的区域、工作空间域名和模型 ID 填写 URL。选填 `SERVICECAT_DASHSCOPE_REALTIME_VOICE`，省略时使用服务默认音色。切换到 OpenAI 时修改设备的 `provider` 为 `openai`。仅在服务启动时读取设备注册表。管理员可在终端空闲或离线时切换授权模式和等待时间，重启后按环境配置恢复。
- 公网需要 TLS，开发测试允许本机回环 `ws://`。地址必须带 `?model=...`，禁止 URL 用户名、密码和片段。密钥通过 Authorization 请求头发送。生产环境仅配置受信任、获准接收音频的域名。设备页“已配置”只检查配置是否具备，无法证明云端余额、模型权限或协议版本。
- 设备令牌请按[网关手册](sim.md)逐台生成。测试前确认语音传输授权、允许的被叫号码和计费方式。坐席接管需要另外配置工作区 ASR 和 TTS。管理员切换模式须等本次通话结束。

## 模型接口

[协议适配器](../server/realtime.ts)等到 `session.updated` 再发送数据。使用手动提交，避免本地和服务端各切一次话段。模型收不到工作区工具或调用权限。

| 项目 | OpenAI Realtime GA | 阿里云百炼 Qwen Omni Realtime |
| --- | --- | --- |
| 消息 | `session.update` 使用 `type=realtime`、`output_modalities` | `modalities=["text","audio"]`，`turn_detection=null` |
| 输入 | 设备 16 kHz 单声道 PCM16 线性插值至 24 kHz，转写使用 `gpt-4o-mini-transcribe` | 16 kHz 单声道 PCM16，转写使用 `qwen3-asr-flash-realtime`。Qwen3-Omni 使用旧格式字段，Qwen3.5-Omni 使用 `audio.input.format` 与 `audio.output.format` |
| 历史 | 由 `historyLimit` 控制。直通默认 6，转写分流、只读注入与级联的实时问候候选默认 0。从最近八条消息选出已提交的用户和助手原文，取最后 0 至 6 条，每条最多 600 个字符 | 逐话段，当前未注入历史消息。需要跨轮业务指代时使用级联 |
| 音频与文字 | `response.output_audio.delta`、`response.output_audio_transcript.*` | `response.audio.delta`、`response.audio_transcript.*` |
| 返回终端 | 24 kHz PCM16。有直通协议时复用原分块，其他情况封装为 WAV | 相同 |

端到端主引擎在空闲时确认起话就建连，发送预留的起话帧和后续 20 ms 采集帧。千问使用 16 kHz，OpenAI 插值转换最多需要再等一帧。有前序识别排队时先完成分段，再以约 100 ms 的块送入 `input_audio_buffer.append`。级联启用实时问候候选时，也在分段后才启动候选请求。

每个实时请求在话段结束后发送一次 `input_audio_buffer.commit`。直通和级联的问候候选可随即请求生成。`intent` 等待终稿判断。`guided` 允许先准备只读引导，提供商回显引导后才能请求生成。转给工作区的输入无需等待音频模型完成回答。

协商 `flow-v1` 和 `pcm24-v1` 后，默认启用增量交付。直通模式且无需识别附和词时可先播后补转写。问候候选须先核对主转写。需要识别附和词的输入也先等转写。模型回复须有有效音频、输出文字和成功的 `response.done` 才记录成功。迟到的输入转写只回填原消息，完成后最多保留两个待转写连接，每个最长 2 秒。缺少输入原文的关联回复不会成为下一轮历史。设置 `SERVICECAT_REALTIME_INCREMENTAL=0` 可在重启服务后退回整轮交付。未协商直通的设备继续使用 WAV。

握手上限 5 秒，整次请求上限 30 秒，输入 WAV 与单条 WebSocket 消息各限 1 MiB，最多接收 4096 帧，音频累计最多 4 MiB。增量单块解码后最多 64 KiB。未获准入前缓存超过 64 KiB 即淘汰，已进入模型队列时以 64/16 KiB 暂停和恢复读取，128 KiB 是队列硬上限。设备下行仍有独立额度。出错、取消或超限时关闭连接，界面不回传模型错误原文。

参考 [OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime/)、[百炼实时交互](https://help.aliyun.com/zh/model-studio/realtime)、[百炼客户端事件](https://help.aliyun.com/zh/model-studio/client-events)。兼容服务须支持表中消息、输入转写与 PCM 输出。只兼容 Chat Completions 的网关无法使用此路径。

## 轮次如何共享状态

在轮次详情查看「语音仲裁」。`caseInfo.voiceRouting` 保留配置、输入来源、实际回复、播放方式、原因和历史条数。旧数据可查 `voice.arbitrated` 事件。解读时分别看以下字段。

- `primary` 记录设备主引擎，`output` 表示本轮由工作区（`workspace`）、实时模型原声（`native`）或坐席（`operator`）回复。保留的 `mode` 是旧协议配置值，`engine` 是旧版回复标签。
- `input`、`trigger`、`playback` 记录输入来源、触发方式和播放方式。例如 `realtime / transcript / tts` 表示工作区接收实时终稿并用 TTS 播报。`asr / greeting / audio` 表示级联保留 ASR 原话，播放获准的实时问候。缺少字段的旧记录不可按当前设备配置倒推。
- `candidates` 为工作区识别和实时服务保留固定记录位。`requested` 对应「已发起请求」或「未发起请求」，表示适配器是否被调用。`skipped` 表示未参与，`transcribed` 表示只采用其转写。记录项数与计费请求数无直接对应关系。费用以服务商回执和账单为准。
- 本地打断与转写复核单独记录在 `voice.signal` 和 `voice.observed`。启用文本模型选择的工作区回复另看「文本模型仲裁」。

工作区识别耗时包括排队。实时服务耗时从开始等待到结果可用或放弃，增量模式不含已提前完成的上传和后续生成。两项可能重叠，不能相加推算首帧时间。详见[流控与观测](streaming-performance.md)。摘要不复制候选正文、音频或密钥。历史文字可能包含敏感信息，启用前应确认接收方和用途。

## 级联问候候选与故障演练

1. 仅在获准开启实时问候候选后测试。空问候清单、待补槽、处理中的回复或已启用的主题限制等会预先排除问候候选。通过前置检查时，[仲裁器](../server/simArbitration.ts)会在工作区 ASR 判断语义前启动实时请求。非空问候清单约束最终采用，无法阻止非问候音频外发。
2. 仅对合格问候等待 `arbitrationMs`，从 ASR 完成后计算，允许 0–2000 ms。双方转写归一化后须一致，提交前再次检查会话和业务条件。超时、分歧或候选失败都继续级联。主识别失败时不能拿未经核验的候选代替正式输入。
3. 分别用问候和查单复测，查看 `voice.arbitrated`、`voice.failed`、`sim.downlink` 和 `sim.interrupted`。查单不等待问候窗口，已取消的候选也可能计费。端到端直通失败时停止本次呼叫，不自动换供应商。
4. 先在无外网的本地服务执行下列测试。实机验收时分别测试问候、查单、沉默、打断、拔网线、重新上线及两台设备同时通话。对照会话 ID、设备 ID、通话 ID，确认上一通电话没有向下一通播报。

```sh
node_modules/.bin/tsx --test tests/realtime-provider.test.ts tests/sim-realtime.test.ts tests/sim.test.ts
node_modules/.bin/tsx --test tests/sim-routing-config.test.ts tests/sim-eligibility.test.ts tests/voice-observer.test.ts tests/frequency.test.ts
```

本地验证使用回环协议服务和占位数据，覆盖请求格式、晚到转写、竞争、取消及设备隔离。真实模型的可用性、语音质量、运营商回声和首帧分布需要独立验收。
