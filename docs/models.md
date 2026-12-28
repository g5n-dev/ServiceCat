# ServiceCat 模型与语音接入

[外接终端的实时语音模型](realtime.md)支持千问 Omni Realtime 与 OpenAI Realtime WebSocket，按设备选择语音路径。工作区模型用于级联和人工接管。端到端受控路由也可将转写终稿交给工作区处理，再用工作区 TTS 回复。管理员可在智能体上配置[一至三个文本模型及优先窗口](compute-windows.md)，仅对符合条件的工作区文本生成生效。

## 从工作台开始

1. 启动 Studio，使用管理员账号登录，进入「模型接入」。顶部依次列出语音识别、对话模型、语音合成。每种用途可独立设置一个工作区默认模型。
2. 点击「添加模型」，按「云端服务 / 本机部署」选择预设，或填写自定义服务地址、密钥和模型 ID。预设只提供协议与默认参数，不会自动授予图片输入权限。支持获取列表的服务可以直接选择。只提供推理接口的服务请手动填写模型 ID。
   - 对话模型需要图片时，必须显式开启「允许图片输入」。未开启及旧配置均按文本模型处理，图片不会进入上游请求体；文本附件仍按原有链路处理。此开关仅控制传输能力，**不代表零留存、不训练、特定区域或任何供应商合同承诺**。
3. 点击「测试连接」。对话测试会发送一条简短中文请求，语音测试会发送静音样本或短句。使用计费端点可能产生费用。
4. 勾选「设为默认」后保存。要对特定智能体使用独立模型，进入「智能体」编辑对应配置。取消默认后，显式绑定仍生效。删除前需解除绑定。
5. 在「实时会话」发送问候，打开「链路追踪」检查 `model.started` 和 `model.completed`。模型失败时可在 `model.failed` 查看错误，系统会标注本地规则回复。审批、补参、人工接管等受控分支由运行时直接处理。

## 对话协议

| 协议 | 服务地址示例 | 接口 |
| --- | --- | --- |
| [阿里云百炼按量付费](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions/) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | OpenAI 兼容，预设 `qwen-plus` |
| [OpenAI 兼容](https://platform.openai.com/docs/api-reference/chat/create) | `https://api.openai.com/v1` | `POST /chat/completions`、`GET /models` |
| [Ollama 原生](https://docs.ollama.com/api/chat) | `http://127.0.0.1:11434` | `POST /api/chat`、`GET /api/tags` |
| [Anthropic](https://platform.claude.com/docs/en/build-with-claude/streaming) | `https://api.anthropic.com/v1` | `POST /messages`、`GET /models` |
| [Vertex AI Gemini 原生](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/inference) | `https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>` | `POST /publishers/google/models/<model>:generateContent`、`:streamGenerateContent?alt=sse` |

Vertex 原生只用于对话模型，不支持 ASR/TTS，也不提供模型列表发现。`vertex_ai/` 前缀会在原生请求路径中剥离；项目、地域和端点必须由用户提供，不能从显示名推断。凭据栏接收**已签发的 OAuth access token**，应用不执行 OAuth 交换或刷新；无完整端点或有效凭据时保持未真实联通。仅 STOP 类 finishReason 视为正常完成，MAX_TOKENS 报长度错误，安全/内容策略等异常结束即使带部分文本也不会计为成功。

填写 Base URL 即可，路径由网关追加。远程服务使用 HTTPS，回环地址也接受 HTTP。对话模型只有在声明并显式开启「允许图片输入」后才会接收图片，选择视觉模型本身不会自动开启。兼容服务不支持流式用量时，可在「调用参数」关闭流式输出。成功调用缺少用量时，工作台会[本地估算缺失项](guide.md#系统-apm会话-apm-和-token-统计)，明确上报的零值仍保留。费用和预算只采用实报的输入与输出分项。流式响应中途明确报错时，即使随后收到结束标记，也不会把已生成的片段计为成功调用。

百炼地址和密钥必须属于同一地域。使用工作空间专属端点时，请按控制台提供的地址替换预设。应用后端需要标准按量付费 API Key。[Token Plan 使用规范](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage) 限定交互式工具场景。个人套餐请从顶栏打开[运营助手](../sdk/servicecat-assistant/README.md)，选择「阿里云 Token Plan」。如果误填进模型表单，可放弃编辑并直接打开运营助手。此操作会丢弃未保存的表单，不会转交密钥。

首次启动新工作区时，网关尝试从本机 11434 端口发现已安装的 Ollama 模型，优先选择 `qwen2.5:0.5b`。设置 `SERVICECAT_DETECT=0` 可跳过探测。没有默认模型时，未单独绑定模型的智能体使用本地规则。随后启动 Ollama 可在「模型接入」手动添加。

## 阿里云百炼语音识别

1. 租户管理员打开[语音识别](http://127.0.0.1:4318/studio#models?tab=asr)，选择「百炼语音识别」。在企业租户下使用自己的工作台地址。
2. 选择北京或新加坡，输入百炼控制台的工作空间 ID。核对自动生成的专属服务地址，填写该地域具备模型权限的标准 API Key。服务端加密保存，无需把模型凭证写进环境变量。
3. 点击「测试连接」会提交静音 WAV，云端可能计费。测试通过后保存并设为默认识别模型。到「语音交互」导入有权使用的中文录音，检查字幕、意图和响应。切换前请确认录音可以发送给该云服务。
4. 可随时将默认识别切回 Whisper。切换显示语言不会改变录音处理路径。

根据[千问语音识别 HTTP API](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-http-api)，此预设使用 `qwen-audio-3.0-asr-flash`。应用按完整话段提交，提供中文识别提示，单段限制 5 分钟与 10 MB。浏览器麦克风由本机 Rust 音频服务分段，外接终端由服务端 TypeScript 分段。两者都等待云端返回最终文本后再做语义判断。云端模式不提供本机 Whisper 的增量预览。

[Token Plan 语音识别](https://help.aliyun.com/zh/model-studio/token-plan-speech-recognition)列出同一款模型。[套餐权限](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage)将调用限定在交互式工具场景，自建服务后端使用标准接口。测试使用本地协议服务验证请求格式、返回解析、地址变更、密钥保留和录音链路，不代表真实云端授权、识别精度或延迟已经验收。

## MiniMax 级联语音合成

1. 在[模型接入 → 语音合成](http://127.0.0.1:4318/studio#models?tab=tts)选择「MiniMax 语音合成」。预设使用 `speech-2.8-turbo` 和系统音色 `Chinese (Mandarin)_Lyrical_Voice`，也可切换到 HD 或其他支持的型号并填写有权使用的音色 ID。
2. 使用和账号、密钥对应的服务地址。中国大陆默认 `https://api.minimax.cn/v1`，华北可用 `https://api-bj.minimaxi.com/v1`。国际站默认 `https://api.minimax.io/v1`，美国西部可用 `https://api-uw.minimax.io/v1`。填写 API Key 后测试连接，这会向所选地区发送短句，可能计费。
3. 设为本租户默认语音合成并保存。级联模式由当前 ASR 转写，工作区处理意图并生成回复文本。外接终端的回复文本先进入播放队列，出队时调用 MiniMax，服务端收到音频块即可下发。浏览器朗读接口继续返回完整音频。实时模型原声使用服务商的音色设置，无需再次合成。

使用支持流控的语音终端时，可在服务端设置 `SERVICECAT_SIM_PHRASES=1`。低风险的流式纯对话可以提前入队最多五段连续短语，每段出队时独立发起一次 TTS。队列按终端播放回执推进，余文在终稿验证后补齐。可能增加请求次数、费用和段间停顿。需要整句审核时保持关闭。详见[适用条件与验收](streaming-runtime.md)。

服务端根据[同步语音合成接口](https://platform.minimaxi.com/docs/api-reference/speech-t2a-http)向 `POST /v1/t2a_v2` 提交本次合成的文字，接收 SSE 流式返回的单声道 MP3，逐帧解码十六进制音频。已播放的音频块不会因结束帧包含汇总音频被重复下发。连接取消、响应超时或流中断时停止读取。密钥仅由后台网关向模型服务发送。测试仅使用本地协议夹具，不验证真实账号权限、音质或云端首包时延。

## Rust 本机语音

访客页默认使用级联。部署[访客混合语音和端到端语音](guest-voice.md)时，Rust 仍负责分段。实时模式的终稿由实时模型提供，勾选提前识别后可在停说前发送音频。

**本机音频服务**独立运行。浏览器接入工作区 ASR 时，[语音活动检测](../voice/src/audio.rs)借鉴 Pipecat 的四状态设计，在 Rust 中实现静音、起话确认、稳定讲话和结束确认。若使用浏览器自带的 Web Speech API，则由[浏览器端代码](../web/useVoice.ts)检测起话。

**终端话轮控制**运行在 Node.js 进程内。[voiceControl.ts](../server/voiceControl.ts) 加载由 [Rust 控制模块](../voice/src/pipeline.rs)编译的 `voice/pipeline.wasm`。`step` 处理状态迁移，`admit` 判定新请求启动、排队或容量已满，`resolve_speech` 根据策略和语音信号决定播放动作。外接终端的原始 PCM 由 [TypeScript](../server/simCapture.ts) 分段，WASM 接口只收发整数。

| 现象 | 排查位置 | 处理内容 |
| --- | --- | --- |
| 浏览器工作区 ASR 漏掉开头、结尾或长句中断 | [Rust 实时音频](../voice/src/audio.rs) | 重采样、20 毫秒分帧、底噪估计、起话与续话阈值、预览及最终 WAV 分段 |
| 外接终端分段异常或打断未生效 | [终端采集](../server/simCapture.ts)、[语音信号](../server/voiceSignals.ts)、[播放队列](../server/simPlayback.ts) | 先查上行缺帧和起话，再核对主转写、播放动作及终端回执 |
| 识别错误、合成失败或录音指标异常 | [Rust 语音服务](../voice/src/providers.rs)、[离线声学分析](../voice/src/analyze.rs) | 本机转写、调用系统音色合成，以及按指定声道角色分析录音 |
| 「嗯」「知道了」等附和词打断了客服 | [Node 语音桥接](../server/voice.ts)、[播放控制](../web/useVoice.ts) | 服务端下发打断配置和识别判断，浏览器据此暂停或停止播放。语义模式会等待未说完整的附和词 |
| 知识过时、意图路由或审批错误 | [知识检索](knowledge.md)、[验收记录](verification.md) | 由 Node 业务层处理。修改声学参数不会改变知识有效期或审批规则 |

本机语音服务仅监听 127.0.0.1。识别由 whisper.cpp 处理，合成使用 macOS 系统音色。原生 16 kHz 单声道 PCM16 WAV 可直接送入解码器。其他支持的录音由 ffmpeg 解码。单段语音最长 60 秒，最多同时接收 4 个识别请求和 2 个合成请求。Whisper 默认使用两个解码器，共用一份模型权重。第二个解码器分配失败时退回单路。请求断开后，尚在运行的推理会收到取消标记，原生计算退出后才归还解码器。

设置 `SERVICECAT_ASR_WORKERS=1` 可以为单访客或内存有限的机器节省资源。仅支持 1 或 2，设置后需重启语音服务。并发接收上限仍为 4。可用 `node --import tsx scripts/bench-asr-pool.ts --compare-workers` 在同一 release 构建上复测。[本机实测](voice-remote-review.md)同时列出了中位数、尾延迟和常驻内存。

**实时麦克风在检测到停顿后才提交整句。** 例如客户连续说了 21 秒，在最后一秒更正订单号，工作台只会用完整转写发起一轮业务处理。本机 Whisper 在前 20 秒可以提供预览，预览可触发打断和本地预判。单段录音上限为 60 秒，包含起话前保留的声音和结尾静音。到达上限仍未检测到结束时，工作台丢弃本段并提示重新开启麦克风。请分句重说。连接在句中断开时也不会提交半句。

升级时请同时更新 Studio 和 Rust 服务。两端在 WebSocket 握手中用 `X-ServiceCat-Endpoints: 1` 确认整句模式。旧客户端仍按 20 秒分段。新版 Studio 连接旧版 Rust 时，无法区分恰好 20 秒的停顿和强制切片，会拒收该段并提示升级。详见[新旧协议与超限测试](../voice/tests/stream/transport.rs)和[语音桥接回归](../tests/realtime.test.ts)。

FFmpeg 6.1.1 遇到 FLAC 尾帧校验失败时，可能输出部分音频并以成功状态退出。录音分析和语音识别都会同时检查解码错误和退出状态。只要 FFmpeg 报错，就拒绝整段录音，避免把残缺语音当作完整发言。该行为已用 FFmpeg 6.1.1 和 7.1.5 验证。

旧客户端采用 20 秒分段。连续讲话跨过上限时，Rust 仍按续话阈值判断较轻的尾音。只有确认续话才发出下一段的起话事件，剩余静音不会单独送去识别。通话中调短结束等待时间，若已有停顿达到新阈值，服务会在处理下一包语音前先结束上一段。调低续话阈值可保留较轻的声音，在嘈杂环境中也可能延后断句。

通话中调短结束等待时间，若已有停顿达到新阈值，服务会在处理下一包语音前先结束上一段。调低续话阈值可保留轻声尾音，在嘈杂环境中也可能延后断句。旧协议对 48 kHz 等输入重采样时，会排除强制切片后的滤波余波，避免纯静音触发第二次起话。[分段测试与 CPU 对照](verification.md#12-月-16-日过期知识拦截与实时语音续播)

如果看到「语音记录保存失败」，请先检查工作区数据库是否可写，再重新开启麦克风。工作台会关闭本次采集连接，写入失败的事件不会出现在下一次提交中。

启用语义打断后，坐席和访客在客服回复生成期间说「知道了」等附和词，仍可听到本轮完整回复。访客静音只暂停麦克风采集。等待麦克风授权时也可以取消，稍后授权只会释放已取消请求取得的音轨。

在访客咨询页或工作台语音页点击退出时，浏览器立即停止收音和播报。等待退出结果期间，迟到的麦克风授权、建会回执和识别终稿不能重启收音。退出请求失败时，页面提示错误，需手动重新开启麦克风。已提交给服务端的业务任务仍按其原有状态处理。

在 macOS 上准备 Rust 工具链、CMake、Clang、ffmpeg 与中文音色。下列命令准备 [Whisper 多语种 base 权重](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.bin)，并从项目根目录启动服务。缺少权重时第一条命令下载约 148 MB，已有文件则只检查 SHA256。离线安装时可提前将权重放在 `.data/models/ggml-base.bin`。Apple Silicon 可开启 Metal。仅用 CPU 时去掉 `--features metal`。

```sh
npm run voice:prepare
bash scripts/rust.sh build --release --features metal
voice/target/release/servicecat-voice .data/models/ggml-base.bin 4321
```

确认 Studio 和语音服务均已运行后，执行 `npm run voice:configure`。脚本会检测本机 4318 和 4321 两个端口，使用首次创建的本机管理员密码登录，测试两个端点后激活语音默认配置，最后退出该登录会话。初始密码已重置时，使用 `npm run voice:configure -- --prompt` 交互输入。自定义工作区和端口可通过 `--data-dir`、`--studio-port` 和 `--voice-port` 指定。

也可在「模型接入」依次添加「语音识别」和「语音合成」，预设选择「本机 Rust 语音」，分别设为默认。两者都使用 `http://127.0.0.1:4321/v1`，模型 ID 分别为 `whisper-base` 和 `macos-say`，音色默认为 `Tingting`。系统支持的音色可以用 `say -v '?'` 查看。

点击「语音交互」中的「测试语音链路」，用合成样本核对识别、意图、回复和朗读。「开始对话」需要浏览器麦克风权限，建议佩戴耳机。取消语音默认值后，工作区恢复浏览器语音服务。浏览器原生识别的可用性及网络处理方式取决于浏览器和系统。

配置工作区 ASR 时，浏览器通过 AudioWorklet 采集 PCM，经 Studio 已登录的 WebSocket 连接交给本机 Rust 服务重采样、检测语音活动并分段。本机 Whisper 可以在说话过程中返回预览。云端兼容识别服务只收到完整的话段，避免对中途预览重复计费。若使用外部识别与合成模型，可用 `voice/target/release/servicecat-voice - 4321` 仅启动音频流处理。使用其他 Rust 端口时，同步设置 Studio 的 `SERVICECAT_VOICE_PORT`。

其他语音服务可按 [OpenAI 转写](https://platform.openai.com/docs/api-reference/audio/createTranscription) 和 [语音合成](https://platform.openai.com/docs/api-reference/audio/createSpeech) 协议配置，分别追加 `/audio/transcriptions` 和 `/audio/speech`。录音上限为 10 MB，单次朗读请求最多 4096 字符。

## 数据与凭证

- 选用外部服务时，相应的会话上下文、附件、音频或朗读文本会发送给所选服务。请使用有权处理这些数据的端点。对话模型仅在 `vision: true` 且操作员显式开启「允许图片输入」时接收图片；这是应用侧末道防线，不能替代数据分类和供应商审查。
- **ZDR / 零留存与训练条款**：当前代码没有也无法证明上游零留存或不训练。本地 `retentionDays` 只清理本地事件/证据，不是上游 ZDR 开关。上线前必须单独核对 DPA、零留存、Beta 服务、缓存、图文输入、跨平台条款和受限区域路由；本机 Ollama/Whisper 可减少外发，但仍需保护本地数据目录。
- 语音仿真中的沙盒模拟业务工具和对话模型，语音识别与合成仍使用当前服务。要让音频留在本机，请将识别和合成都设为本机服务。
- 模型密钥由服务端加密保存，状态接口只返回是否已配置。编辑时留空保留原密钥。更换地址或协议后需重新输入或明确移除。
- 本机工作区默认在 `.data` 下保存 `studio.sqlite`、`master.key` 和 `model-keys.json`。请限制该目录的访问权限。备份或迁移前先关闭服务，保留整个数据目录。密钥文件和密文同时外泄会失去保护。
- 首次启动前可使用 `SERVICECAT_MASTER_KEY` 提供 32 个随机字节的 Base64 编码值。后续启动需要提供相同的值。直接更换主密钥会导致已有凭证无法解密。

## 回归验证

```sh
npx tsx --test tests/gateway.test.ts tests/voice.test.ts tests/model-data-governance.test.ts
npx playwright test tests/servicecat-model-presets.spec.ts tests/models.spec.ts tests/quick-model.spec.ts
SERVICECAT_TEST_VOICE=1 npx tsx --test tests/realtime.test.ts tests/voice-resilience.test.ts
SERVICECAT_TEST_OLLAMA=1 SERVICECAT_TEST_VOICE=1 npx tsx --test tests/gateway.test.ts
npm run build
SERVICECAT_TEST_OLLAMA=1 npx playwright test tests/models.spec.ts
```

常规网关测试使用临时工作区和本机 HTTP 测试服务，覆盖协议解析、错误处理、密钥保护、重启恢复与语音接口。额外的环境开关分别启用真实 Ollama 和 Rust 本机语音服务测试。浏览器的可选 Ollama 测试默认选择 `qwen2.5:0.5b`，可通过 `SERVICECAT_TEST_MODEL` 修改。语音测试使用合成样本。

第二条命令只需运行当前版本的 Rust 音频服务，可用 `voice/target/release/servicecat-voice - 4321` 启动。测试通过本机 WebSocket 输入受控 PCM 信号，由本机测试服务返回预设转写，覆盖长句、超限、断线、数据库拒写和重连。这组测试验证端点和业务提交次数，识别精度需另行实测。

### Rust 语音实测

启动 Rust 语音服务后，可用以下命令验证本机识别和浏览器链路。默认服务端口 4321，其他端口请设置 `SERVICECAT_VOICE_PORT`。

```sh
npm run voice:bench
npm run voice:verify
npm run voice:verify -- --customer
```

第一条命令通过系统音色 Tingting 合成 3 句中文样本，先热身 1 次，再按固定顺序串行识别 15 次，每次检查去除标点和空白后的文本。统计的是 Rust 转写服务内部耗时，不含模型加载、语音等待、对话生成或朗读。

后两条命令分别从工作台和访客咨询页面进入，使用临时工作区和 Chrome 的虚拟麦克风输入合成 WAV，检查实际识别、意图更新、业务执行和回复合成。它们不会读取已有 Studio 工作区或使用真实麦克风。

多人同时讲话时，运行 `npm run voice:concurrent` 可通过独立访客连接检查转写、意图和业务处理。结果分别统计逐字一致率和业务通过数。例如[六路回环验收](verification.md#12-月-15-日知识增量同步与语音分段)中，「转人工客服」被听成「转人工客户」，仍然正确转人工。此项耗时从讲话结束算到最终识别，包含结束等待，与单句转写耗时口径不同。
