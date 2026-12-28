# 语音终端接入与 Linux 蜂窝网关

[会话背景与候选策略](session-brief.md) · [自适应推拉流与 OpenTelemetry](streaming-performance.md) · [弱网对照](media-benchmark.md)

外接语音终端主动连接 ServiceCat，无需开放入站端口。云端按租户和设备 ID 寻址，每次接通创建独立的 `sim` 会话，智能体和接管后的坐席只向该通话发送回复。

- **自有终端**　先[配置云端](#2-配置云端)，再实现[网关协议](#协议与排查)。云端校验设备凭据和通话状态，不要求终端提供 SIM 卡信息。设备或适配程序要负责本地呼叫控制、音频采集、播放和回执。`/api/sim`、`SERVICECAT_SIM_DEVICES` 与 `sim.*` 是现有接口、配置和事件名称。
- **蜂窝电话**　以下硬件和安装步骤针对仓库提供的 [Linux 参考网关](../sdk/sim/)。它通过带 SIM 卡的语音模块建立蜂窝通话。网关可通过 Wi-Fi 或有线网络连接云端。
- **浏览器**　用麦克风对话或做电话仿真，按[工作区语音配置](models.md)操作即可。浏览器使用独立的会话接口，不需要设备令牌。

## 1. 确认蜂窝网关硬件

- 猫池或蜂窝模块需要已注册的语音业务、适配运营商的语音固件及可用的语音卡。确认模块在当前运营商下能打电话，若需 VoLTE 请先完成注册。
- Linux 应能独占 AT 串口。参考客户端要求支持 `AT+CPIN?`、`ATS0=0`、`AT+CLCC`、`ATD<number>;`、`ATA`、`ATH`。调制解调器收到命令后应在 4 秒内返回 OK，并允许用 CLCC 查询实际进度。使用单通话模式，禁用呼叫等待，避免其他程序同时操作串口。
- 用 `arecord -l` 和 `aplay -l` 找到**蜂窝通话专用**的双向 USB 音频通道。采集端读到远端声音，播放端把声音送给远端。用 `plughw` 转成 16 kHz 单声道。按模块手册先完成 USB 语音路由、增益与回声消除设置。只有数据网卡、短信口或电脑麦克风无法传输蜂窝通话。如果模块只暴露数字 PCM 引脚，需先通过硬件适配和驱动将它们映射到 ALSA。
- 以专用的非特权账号运行网关，授予对应串口和声卡的权限。Debian 常用 `dialout` 和 `audio` 组。拔插 USB 后核对设备名，优先使用 `/dev/serial/by-id/...` 与稳定的声卡名。

## 2. 配置云端

默认模式下，在「模型接入」启用并测试本租户的 ASR 和 TTS。选择启用中的智能体，核对可调用的业务能力与审批规则。电话中的客户口述信息会触发同一套意图和业务流程，身份校验应由业务系统执行。

用 `node -p 'require("node:crypto").randomBytes(32).toString("base64url")'` 为每台设备生成不同的令牌。把下例占位符替换后，通过密钥管理服务向 Node 进程注入环境变量并重启服务。令牌为 32–128 个字母、数字、下划线或短横线，禁止把令牌写进仓库、URL 或浏览器。

```sh
SERVICECAT_SIM_DEVICES='[{"tenant":"default","id":"front-01","agentId":"mia","token":"<独立令牌>","allowDial":[],"autoAnswer":false}]'
```

- 未设置变量时默认没有任何设备。最多 64 个绑定，每台设备一个连接、一路通话，与浏览器语音共享 64 个 WebSocket 名额。控制台操作需发给持有设备连接的 Node 进程。多实例部署参见[租约与断线续接](#多实例归属与断线续接)。
- `allowDial` 是 E.164 格式的完整号码数组，须含加号和国家码。默认空数组只接听。Linux 参考网关还会校验本地号码清单。自有终端也应在本地核对号码再拨出。仅使用已获许可的目的号码并核对通话费用。
- 默认由管理员手动接听。业务明确允许自动接听时，单独为该设备配置 `"autoAnswer":true`。设备来电、智能体与语音模型已启用时，云端发送带通话编号的接听指令。网关自身保持自动接听关闭。更换令牌时重启服务并更新设备端，已接通的电话会被中断。

### 为每台设备选择语音路径

在 `SERVICECAT_SIM_DEVICES` 的设备绑定中用 `primary` 选择一个主引擎。未指定路径时默认使用级联，关闭实时问候候选。云端配置决定音频发往哪里，设备始终使用相同的网关协议。切换前确认[第三方接收的音频、文本与计费范围](realtime.md)。

| 主引擎 | 输入与回复 | 自动接待所需服务 |
| --- | --- | --- |
| 级联 `cascade`（默认） | 工作区 ASR 转写。工作区判断意图、处理工具与审批，再由 TTS 播报 | 工作区 ASR 和 TTS，按需配置对话模型 |
| 端到端 `realtime` | 实时模型直接处理音频。`realtimeRouting` 决定是否向工作区交接转写终稿 | 实时模型。`intent` 和 `guided` 还需工作区 TTS |

端到端的 `provider` 取 `openai`（默认）或 `dashscope`。`direct` 为默认路由，使用模型原声，不授予工具权限。`intent` 仅放行符合条件的问候。`guided` 可注入经核实的只读信息。后两种路由需要工作区处理时，只交接输入终稿，省去再次识别。详见[控制与时序](voice-pipeline.md)。

设备绑定还可配置[原声等待预算](realtime.md#限制原声候选等待时间) `hybridBudgetMs`。留空沿用原有时限，正整数 1–1500 从判尾开始计时，包含排队。设为 0 时，级联完全跳过并行问候，受控实时模式保留转写并交工作区处理。直通不受影响。

人工接管要求工作区 ASR 和 TTS。接管后的新话段只转写给坐席，坐席录入文字后由工作区 TTS 向原终端播报。浏览器无法向终端通话注入模拟客户文本、临时转写或麦克风流。

### 按需启用附加处理

- **服务端打断判断**　两种主引擎都由 [TypeScript](../server/simCapture.ts) 对终端音频分段。Node.js 内嵌的 [Rust/WASM 话轮引擎](voice-pipeline.md)根据起话和主转写的分类决定播放动作，无需额外调用语音服务。
- **转写复核**　`observerProvider` 默认不配置。显式配置后，获准的话段可额外发往该服务商转写并产生费用。复核结果只进入轮次观测，不参与播放、业务或主转写选择。
- **文本模型选择**　在「智能体」配置对话模型。工作区只在符合条件的文本生成阶段选用候选。详见[模型与窗口设置](compute-windows.md)，其中 `computeWindows` 调整合成分段，`initialBytes` 调整下行起始额度。低风险对话可按需启用 `SERVICECAT_SIM_PHRASES=1`。
- **实时问候候选**　仅在显式指定 `"primary":"cascade"` 时可以设置 `"greetingCandidate":true`，另外需要实时服务。工作区 ASR 仍负责正式输入。`realtimeRouting` 仅对端到端生效。

**非空问候清单无法限制音频外发。** 开启问候候选且通过前置检查后，工作区 ASR 判明意图前，实时服务就可能收到整段音频，包括查单、投诉等非问候内容。即使随后取消或丢弃候选，工作区 ASR 与实时服务仍有可能分别计费。若无额外音频发送授权，使用 `"primary":"cascade"`，关闭问候候选，并保持 `observerProvider` 未设置。

`"greetings":["你好","您好","喂"]` 可以将可采用的问候收窄为这三句，只接受 [simGreetings](../sim.ts) 中的值。空数组会跳过问候候选请求。仅当工作区确认问候合格后才按 `arbitrationMs` 追加等待，默认 350 ms，范围 0–2000 ms。双方转写归一化后一致、没有业务冲突且会话状态仍允许时，才采用候选语音。业务请求无需等待这个窗口。候选失败或迟到时继续级联。

### 授权与切换

`historyLimit` 可取 0 至 6 的整数。OpenAI 的 `direct` 模式默认最多提供六条历史文字。`intent`、`guided` 及问候候选默认不提供。显式设置的值在同一绑定内切换模式后仍生效。千问当前不接收历史消息。设为 0 只关闭历史文本，不影响本次音频发送。

管理员可在终端空闲或离线时打开「调整语音路径」。设备绑定和管理接口 `POST /api/sim/:id` 的 `configure` 操作都支持 `primary` 与布尔值 `greetingCandidate`。选择 `"primary":"realtime"` 时，候选开关只能省略或设为 `false`。旧版 `engine` 写法仍兼容，同一对象中不能混用新旧字段。配置 `greetingCandidate` 时须指定 `primary`。管理请求还须传入 `arbitrationMs`。

`allowedEngines` 继续按原有协议值授权，必须包含初始配置对应的值，省略时只允许初始组合。`cascade` 仅授权普通级联，`parallel` 仅授权开启问候候选的级联，`realtime` 授权端到端。

| 允许的操作 | `allowedEngines` 示例 |
| --- | --- |
| 只用级联，关闭实时问候候选 | `["cascade"]` |
| 在级联和端到端之间切换，关闭实时问候候选 | `["cascade","realtime"]` |
| 固定级联，允许管理员开关实时问候候选 | `["cascade","parallel"]` |

例如，下面的设备以普通级联启动，允许管理员按需开启实时问候候选。使用设备专属令牌替换占位符。

```json
{
  "tenant": "default",
  "id": "front-01",
  "agentId": "mia",
  "token": "<独立令牌>",
  "primary": "cascade",
  "greetingCandidate": false,
  "allowedEngines": ["cascade", "parallel"]
}
```

确认音频授权与费用后，管理员可向 `POST /api/sim/front-01` 发送以下请求。

```json
{"action":"configure","primary":"cascade","greetingCandidate":true,"arbitrationMs":350}
```

旧客户端的 `"engine":"parallel"` 与上面的级联加候选组合等价。每次调整记录 `sim.configure`。服务重启或停用后重新启用租户时恢复部署配置。

在「轮次观测 → 语音仲裁」或 `voice.arbitrated` 事件核对[主引擎、实际回复来源和请求记录](realtime.md#轮次如何共享状态)。`intent` 表示实时终稿交给工作区，`greeting` 表示采用实时问候。`policy`、`disagreement`、`timeout` 和 `unavailable` 分别表示策略保留工作区路径、转写不一致、候选等待超时和候选不可用。`voice.failed` 记录失败阶段。

ServiceCat 默认只监听回环地址。远程网关使用受信任证书和 WSS，建议通过专用域名只反代设备升级路径。下面的 Nginx 配置放在已启用 TLS 的独立 server 块中，替换本机端口与路径。保留 Authorization，不记录请求头。保持管理界面与普通 API 在本机或受控通道内。

```nginx
location = /api/sim/front-01/stream {
    proxy_pass http://127.0.0.1:4318;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-ServiceCat-Media $http_x_servicecat_media;
    proxy_set_header X-ServiceCat-Audio $http_x_servicecat_audio;
    proxy_set_header X-ServiceCat-Handoff $http_x_servicecat_handoff;
    proxy_set_header X-ServiceCat-Resume $http_x_servicecat_resume;
    proxy_read_timeout 40s;
}
location / { return 404; }
```

平台工作区使用 `/api/sim/front-01/stream`，独立租户如 `acme` 则改为 `/t/acme/api/sim/front-01/stream`。两处路径必须一致。管理页显示的是当前页面主机，单独部署设备入口时应改用实际 WSS 域名。

## 3. 启动 Linux 蜂窝网关

安装 Python 3.11 以上版本、venv、`alsa-utils` 和 `ffmpeg`。复制 [sdk/sim](../sdk/sim) 到设备，在该目录下运行以下命令。通过设备的凭据管理工具注入环境变量 `SIM_TOKEN`，值与该设备绑定的令牌一致。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export SIM_URL=wss://voice.example.com/api/sim/front-01/stream
export SIM_AT=/dev/ttyUSB2
export SIM_BAUD=115200
export SIM_CAPTURE=plughw:CARD=Modem,DEV=0
export SIM_PLAYBACK=plughw:CARD=Modem,DEV=0
export SIM_ALLOW_DIAL=''
.venv/bin/python gateway.py
```

`SIM_ALLOW_DIAL` 接受逗号分隔的完整号码。程序只允许回环地址用明文 ws，拒绝 HTTP 重定向。默认离线后每 3 秒重新尝试连接，断开时对正在处理的电话尝试执行 ATH，重连后不重拨。若设备断电、串口故障或进程遭强制终止，需在硬件端确认通话真实状态。建议为专用设备设置独立的最长通话时限与硬件看门狗。

## 4. 在指定终端收发音频

1. 管理员打开[语音交互 → 语音终端](http://127.0.0.1:4318/studio#voice?tab=devices)。选择目标设备，确认状态为「空闲」。在线只说明已建立设备连接。使用蜂窝网关时，还需验证串口、网络注册和音频方向。
2. 用一部获准的电话呼入，按「接听」。外呼时选择**要出线的设备**，输入完整授权号码并二次确认。终端确认接通并上报 `connected` 后，云端建立会话并打开双向音频。Linux 参考网关用 `AT+CLCC` 确认接通。
3. 对端说话，核对上行字节、识别文本、下行字节及实际声音。默认由对端先开口。需要主动下发指定内容时，从设备进入本次会话，接管后发送文字。系统用该租户的 TTS 合成并定向发送给此设备。需要时再交还智能体。播放回执表示设备端播放器已结束，不能证明对方实际听到。
4. 挂断后查看会话记录。语音门控确认说完到服务端写出首个音频分块之间的毫秒数记在 `sim.downlink` 和输入消息的 `caseInfo.simDownlinkMs`，包括识别、对话处理、等待播放及合成，不含终端解码或运营商延迟。人工接管时也可能包含等待坐席回复的时间。原始 PCM 只在内存中做分段，文本与业务事件受工作区留存设置管理。使用外部语音模型前应确认授权和数据传输范围。

## 协议与排查

接入自有终端时，可参考[控制消息定义](../server/simProtocol.ts)和[模拟终端的收发测试](../tests/sim.test.ts)。设备须先完成呼叫控制，收到 `stream` 后再上传 PCM。连接建立后、通话接通前发送 PCM 会导致断开。

设备使用 `Authorization: Bearer <token>` 发起 WebSocket 升级，不发送 Origin、查询参数或 Cookie。设备 ID 与租户来自路径，设备不能自行指定会话或智能体。每条控制消息为 JSON 文本。下表中从 ringing 或 dial 起的控制消息均携带同一个 `callId`，播放与中断另带 `clipId`，两个 ID 都由服务端生成。

| 阶段 | 云端 → 终端 | 终端 → 云端 |
| --- | --- | --- |
| 就绪 | `ready` 带 `version: 1` | 响应 WebSocket Ping。支持暂停的网关连接后发 `{"type":"capabilities","pause":true}`；具备端侧本地 TTS 的终端可附加 `"tts":true` |
| 呼入 | `ringing` 分配通话编号，然后 `answer` 或 `hangup` | 先发 `ring`，仅在确认接通后发 `connected` |
| 呼出 | `dial` 带 `number` | 实际接通发 `connected`，忙线、拒接或结束后发 `ended` |
| 通话 | `stream` 启动采集 | 每 20 ms 一个 640 字节二进制帧，单声道、16 kHz、16 位有符号小端 PCM，静音也发送 |
| 回传 | `play` 带 `mime`，随后依次发送不超过 16 KiB 的二进制分块，正常结束发 `playEnd` 和 `bytes`；或对上报 `tts:true` 且开启 `preferDeviceTts`（或未启用云端 TTS）的终端直接发 `speak` 带 `text`。打断时发 `stop` | 边收边解码（或端侧直接合成播报），完成后发 `played`。收到 stop 时立即中止播报并丢弃同编号数据 |
| 打断 | 语义模式在起话时对支持暂停的网关发 `hold`，确认是附和或空转写后发 `resume`，确认打断后发 `stop` | 按 clipId 暂停或恢复播放，保持采集和呼叫控制。立即打断模式会取消仍在识别或生成的上一轮 |
| 结束 | `hangup` | 挂断后发 `ended`，已结束会话的音频不得转入下一通 |

云端使用工作区语音门限在内存中切段，最长连续语音约 20 秒，最多保留 3 段待识别内容。回复文本从播放队列出队时才调用 TTS。音频边到边发，等待每次写入完成后再读下一块，实际首帧时间受模型服务和反代缓冲影响，每段不超过 8 MiB。同一时刻只播放一段，最多缓存 8 段文字。10 秒没有采集帧、15 秒无心跳回应、60 秒未接通、120 秒没有播放完成或单通话达 30 分钟时，服务将结束对应通话或断开连接。默认网关在网络中断时主动释放话路。

本机管理员可从 `GET /api/sim` 查看每台设备最近收到数据或心跳的时间 `lastSeenAt`、上次断开时间 `disconnectedAt`、原因 `disconnectReason` 和上次会话 `lastSessionId`。时间使用 Unix 毫秒，记录保存在当前进程中。默认重新连接不会恢复上一通电话，旧通话编号不能控制新通话。

遇到仅有单向声音，先分清故障发生在本地设备、模型还是网络。上行计数为零时检查录音设备和 `stream` 事件。上行持续增加却没有语音片段时检查远端是否接入录音通道、音量和语音门限。有下行流量却没有声音时检查 FFmpeg 解码与 ALSA 播放通道、蜂窝模块音频路由。如状态反复离线，检查 WSS 证书和反代路径、独立令牌、串口独占与 AT 响应格式。

## 多实例归属与断线续接

默认是单节点模式。多实例部署时，各应用节点使用各自的工作区目录，配置相同的租户、设备 ID、专用令牌、智能体、号码清单和模型。设备通过一个受信任的 WSS 入口连接，入口可以在重连时选择另一个节点。管理端对当前持有设备的节点发送命令。其他节点显示离线并拒绝拨号，管理接口不会代转命令或自动重试。不要在不同节点上把同一物理设备登记为不同的 ID。

### 配置唯一的租约服务

1. 在协调主机独立设置一个持久的本地 SQLite 文件，例如 `SERVICECAT_SIM_REGISTRY_FILE=/var/lib/servicecat/sim-registry.sqlite`。先创建仅服务账号可写的父目录。无需在应用节点共享 SQLite 文件。通过密钥管理器给协调进程和所有应用进程注入相同的独立随机值 `SERVICECAT_SIM_REGISTRY_KEY`，取 32 至 128 个英文字母、数字、下划线或连字符。不要复用设备令牌。
2. 安装仓库依赖后，在协调主机仓库根目录执行 `node --import tsx scripts/sim-registry.ts`。仅监听 `127.0.0.1:4328`，可用 `PORT` 修改端口。跨主机时在受控网络通过 TLS 反代 `POST /v1/lease`，保留 Authorization，禁止缓存、重定向和记录请求头。仅允许受信应用节点访问。协调器是单一写入权威，持久化文件用于保留代次。不要部署各自持有独立文件的多台协调器。
3. 所有应用实例设置 `SERVICECAT_SIM_REGISTRY=https://sim-registry.example.com`，仅本机回环允许明文 HTTP。仅设密钥或仅设地址都会拒绝启动。两个变量均未配置时保持单节点模式。恢复模式必须配置协调器。先停止原单机节点的接入，确认旧设备连接关闭，再切换到全部开启协调的实例，禁止混用两种模式。

协调器以租户和设备 ID 为键，通过独立事务签发六秒租约和单调递增的代次。每个持有者使用独立随机 ID，约两秒续约一次。旧代次的续约、清理和释放均被拒绝。应用在发送拨号或接听前额外原子预订通话，复核设备状态并持久化管理授权。接收和发送音频逐帧使用本地有效期检查，无需等待协调器。单次请求超时 1.2 秒。续约失败或本地超过 80% 租期会终止连接。未确认结束的普通通话需等原租约释放或过期后再冷却三秒。协调器不可用时停止授予新所有权，禁止回落到单机拨号。

### 可选的人工续接

在需要续接的设备绑定中加入 `"handoff":true`，Linux 网关 0.5.0 设置 `SIM_HANDOFF=1`。需在可能接收设备的所有节点启用工作区 ASR 和 TTS。只对已接通且未设置本次通话背景的线路发放一次性恢复票据。代理需转发 `X-ServiceCat-Handoff` 和 `X-ServiceCat-Resume`，禁止将请求头写入日志。票据只在网关进程内存中保存，协调库仅保存摘要。没有开启该选项时仍按原协议断线挂断。

- 进入 `stream` 前，服务器发送一条 `recovery` 指令，携带通话 ID 和一次性票据。正常挂断、协议错误、媒体进程失败、进程退出或拨号尚未接通时，不进行续接。
- 传输意外断开时停止旧音频，网关保持串口独占。以同一个 WSS 地址尝试恢复，重试窗口为 12 秒。每次重连前后用 `AT+CLCC` 复核通话仍处于接通状态，并与之前活动行逐字比较。设备报告的通话标识变化则停止，严禁自动重拨或自动接听另一条线路。
- 原租约释放或过期后，协调器最多为原票据保留 20 秒。票据验证成功即轮换，沿用原始通话编号与 30 分钟上限。接管节点创建新的人工会话，记录 `sim.recovered`，旧会话结束。坐席可以接收新语音转写并回复。两端不复制旧音频、业务上下文、授权、审批或已派发工具。恢复窗口中的声音可能丢失，恢复失败会尝试挂断仍可确认的原线路。
- 该机制保持的是同一条已接通的物理线路。通话列表与历史数据仍按应用节点保存。发生节点崩溃时，原节点的会话在其重启清理时结束。协调器独立故障不能通过新建空库绕过。网关断电或进程退出时无法续接。部署前应使用实际调制解调器校验 CLCC 语义、运营商超时和断电后的通话状态。

回归测试 `npx tsx --test tests/sim-lease.test.ts` 使用本地 HTTP 协调器、两个工作区、独立 WebSocket 以及模拟设备。运行 `python3 -B tests/sim_gateway.py -v` 可用伪串口确认恢复后没有第二次 ATD。

## 自适应窗口与旧版兼容

升级服务端后再安装 0.5.0 配套网关。实时下行直通需要同时收到 `X-ServiceCat-Media: flow-v1` 和 `X-ServiceCat-Audio: pcm24-v1`。只有已选回复的 `play.mime` 为 `audio/pcm;rate=24000` 时，网关才将单声道 S16LE 分块交给 24 kHz 播放设备，跳过 FFmpeg。确认 USB 音频支持该格式，或使用 ALSA `plughw` 转换。需要回退时设置 `SIM_PCM24=0` 并重新连接。只支持旧协议时仍使用 WAV。级联 TTS 沿用模型返回的媒体格式。

窗口协议从 0.3.1 起可用。网关携带 `X-ServiceCat-Media: flow-v1`，以 `stream.flow` 是否存在判断协商结果。未启用时沿用上表的 16 KiB 上限。协商后默认从 2 KiB 在途额度起步。下行单块至多 2 KiB，累计未确认不超过 8 KiB。窗口缩小后已在途数据先排空，不重新发送。上行硬上限为 16 帧。

窗口模式下 `played` 必须晚于 `playEnd`，且该片段的累计 `consumed` 已覆盖全部已发送数据。提前完成会触发协议断开。过期片段的回执不会释放新片段额度。坐席接管或手动打断在事务提交成功后停止对应会话的旧播放。

| 方向 | 控制消息 | 语义 |
| --- | --- | --- |
| 云端到终端 | `stream.flow`、`flow` | 下发或热更新 `windowBytes`、`uploadFrames`、`adaptiveUpload` 和起话参数。语音门控的 `adaptive` 与网络调窗分开 |
| 云端到终端 | `captured.frames` | 每四帧累计确认，按通话从零计数 |
| 终端到云端 | `uplink.frames`、`gap.dropped` | 启用 `adaptiveUpload` 时上报目标变更。漏帧后先报告丢弃数量，再发送新数据 |
| 终端到云端 | `consumed.bytes`、`barge.stopMs` | 按片段累计确认解码输入，或通知已本地打断。进程退出耗时可缺省 |

消息携带 `callId`，播报消息另有 `clipId`。下行正常完成仍需 `played`。可从 `GET /api/sim` 的 `devices[].flow` 查看当前窗口和反馈，或在轮次事件 `sim.delivery`、`sim.interrupted` 与 `sim.local_stop` 核对已完成片段。详情见[采样与调窗](streaming-performance.md)。

## 全双工直推拉流与端侧语音下发

通话处于 `connected` 状态时，受控媒体服务可使用同一设备的 `Authorization: Bearer <token>` 升级连接 `/api/sim/<id>/media`（独立租户为 `/t/<tenant>/api/sim/<id>/media`），无需浏览器 Origin、Cookie 或查询参数，每台设备同一时刻允许一路直推拉流连接：

- **上行直拉（Pull）**　升级时携带 `X-ServiceCat-Pull: 1` 或发送 `{"type":"start","pull":true}`，服务端零拷贝旁路转发终端每 20 ms 的 640 字节 16 kHz 单声道 PCM16 帧；单连接发送缓冲超过 64 KiB 时自动丢弃旁路帧，不阻塞主通话识别。
- **下行直推（Push）**　发送 `{"type":"start","mime":"audio/pcm;rate=24000","windowBytes":8192}`（终端协商 `pcm24-v1` 时可用 PCM24，否则用 `audio/wav`），随后直接发送二进制音频帧。数据经同一 `simPlayback` 窗口限流下发至终端，每块送达返回 `{"type":"consumed","bytes":N}`；发送 `{"type":"eos"}` 后等待终端播放完毕返回 `{"type":"drained","bytes":N,"samples":M}`。终端本地打断时返回 `{"type":"barge","stopMs":T}`，客户端也可发 `flush`、`hold`、`resume` 或 `stop`。
- **端侧 TTS 与定向播报**　Android 终端（如 Beepbo Agent）上报 `{"type":"capabilities","pause":true,"tts":true}` 后，绑定中配置 `"preferDeviceTts":true`（或管理接口 `configure` 切换，或工作区未启用云端 TTS 模型时）会将回复直接以 `{"type":"speak","callId":"...","clipId":"...","text":"..."}` 下发由端侧本地合成。管理端也可对通话中的设备调用 `POST /api/sim/<id>` 发送 `{"action":"speak","callId":"...","text":"..."}` 直接插播文本。

## 离线回归测试

在仓库根目录运行下列命令。Node 测试走真实 HTTP、WebSocket、业务运行时和本地模型接口桩，验证两台设备并发呼入和呼出时的音频隔离。Python 测试使用 Linux 伪终端验证 AT 拨号、拒绝未授权号码、接听及断线挂断，并用进程管道替身验证双向分块和播放回执。两套测试都不触发真实外呼，无法替代具体型号、运营商和声卡的实机验收。

```sh
node --import tsx --test tests/sim*.test.ts
sdk/sim/.venv/bin/python -B tests/sim_gateway.py -v
```
