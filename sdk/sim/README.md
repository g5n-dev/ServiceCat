# ServiceCat SIM 语音终端

这个 Python 包将独占的 Linux 蜂窝语音模块连接到已注册的 ServiceCat 终端。设备主动建立带令牌的 WSS 连接，串口处理呼叫，USB 声卡负责双向媒体。每个进程只使用一个终端和一通活动电话。

## 安装与运行

需要 Python 3.11 及以上、FFmpeg、ALSA 的 `arecord` 和 `aplay`，以及对专用 AT 串口、通话录音设备与通话播放设备的访问权限。先验证 SIM 支持语音、网络已注册、模块支持 CLCC 和单路通话。不要用同一张声卡接入系统扬声器或桌面麦克风。

从 `sdk/sim` 目录运行下列命令。也可将本目录独立交付给终端运维人员。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install .
export SIM_URL=wss://voice.example.com/api/sim/front-01/stream
export SIM_AT=/dev/ttyUSB2
export SIM_BAUD=115200
export SIM_CAPTURE=plughw:CARD=Modem,DEV=0
export SIM_PLAYBACK=plughw:CARD=Modem,DEV=0
export SIM_ALLOW_DIAL=''
.venv/bin/servicecat-sim
```

通过服务管理器的私密环境配置注入 `SIM_TOKEN`，与云端设备令牌保持一致。独立工作区使用带租户前缀的终端 URL。默认不允许外呼。确有授权时，用逗号分隔 E.164 号码配置 `SIM_ALLOW_DIAL`，云端设备也须授权相同的号码。测试先使用获准的入呼。默认断线后终端尝试挂断，并每三秒重新连接，不自动重拨。意外断电时需要独立确认硬件通话状态。

如果已收到独立安装包，使用下列命令安装并检查环境。在配好上述参数和令牌后运行 `.venv/bin/servicecat-sim`。离线部署还需要在安装目录准备兼容的 pyserial 和 websockets 依赖包。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install ./servicecat_sim-0.5.0-py3-none-any.whl
.venv/bin/python -m pip check
```

已有部署可保留 `python gateway.py`，需同时复制 `servicecat_sim/` 目录并安装 `requirements.txt`。构建可交付安装包时执行 `python -m pip wheel . --no-deps -w dist`。本包无需 ServiceCat 服务端代码。嵌入其他 Linux 服务时使用 `from servicecat_sim import Modem, bridge`。在已鉴权的 WebSocket 上发送能力声明 `{"type":"capabilities","pause":true}` 后，调用 `await bridge(ws, Modem(serial_port), allowed_numbers)`。连接方负责鉴权、禁用重定向、握手前检查 SIM 及串口状态和断线后的资源回收。参见 `servicecat_sim/cli.py`。

## 24 kHz PCM 直通

0.5.0 命令行默认发送 `X-ServiceCat-Media: flow-v1` 和 `X-ServiceCat-Audio: pcm24-v1` 两个升级请求头。代理需要保留两者。嵌入时，连接方也要发送这两个头并调用 `await bridge(ws, modem, allowed_numbers, pcm24=True)`。没有协商窗口或未声明直通能力时，终端拒绝裸 PCM。

云端使用 `play.mime=audio/pcm;rate=24000` 表示无容器的 24 kHz 单声道、16 位有符号小端数据，整段长度必须为偶数。终端将数据直接写入一个 `aplay` 进程，沿用暂停、打断、流控和完成回执。第一批数据抵达即可写入播放管道，无需等待 `playEnd`。旧服务端可忽略该请求头，WAV 及其他编码的回复继续经过 FFmpeg，转换成 16 kHz 交给 ALSA。

设备须支持 24 kHz，或者使用具备采样率转换能力的 ALSA `plughw` 设备。在已授权的回环环境验证时，注意确认无音高或速度偏差。要禁用直通，设置 `SIM_PCM24=0` 并重启网关。嵌入方删除 `X-ServiceCat-Audio` 头，使用原来的三参数调用。终端不重播已经开始但中途失败的片段。

## 推拉流与停播

- 客户端升级时发送 `X-ServiceCat-Media: flow-v1`。反向代理需要保留这个请求头。仅当云端 `stream` 带有 `flow` 时才启用窗口控制，否则保持旧协议。旧协议没有本地抢话保护和信用窗口。
- 上行每 20 ms 采集 640 字节单声道 PCM16。独立写任务发送帧，写阻塞时只留一个最新待发帧。未确认数达到当前上行目标后继续本地检测并丢弃新网络帧。收到 `captured` 释放窗口后，下一帧前的 `gap` 消息报告丢失帧数。云端须作话段隔离，不能拼接破损录音。慢网发送一份 `gap` 期间如果还有丢失，优先发送最新帧，新增丢失数留给下一次报告。每帧之前最多各发送一份缺帧和窗口变更通知。通话结束前未上报的最后一段丢失不计入服务端统计。
- 下行按 `windowBytes` 限制待处理数据，写入 FFmpeg 或直通播放器管道并完成 `drain` 后反馈累计 `consumed.bytes`。暂停时停止反馈。这个数值不代表对方已听到的字节数。进程与内核管道、解码器和 ALSA 的缓存需分别测量。
- 仅当服务端授予 `immediate` 时，本地使用相同的起话门限和持续时长，在判定起话后直接终止当前播放进程并丢弃该段迟到数据，无需等待服务端往返。可用时 `barge.stopMs` 记录判定至播放器进程退出的时间，排除起话检测时长、声卡和运营商缓冲。`semantic` 模式由云端判定是否恢复，`off` 不触发本地打断。活动通话可接收 `flow` 热更新。
- 媒体及呼叫控制消息写操作连续三秒未完成会结束本次连接。播放器或解码器异常退出时，终端取消等待中的媒体读写并释放同一片段的其余子进程，不发成功回执。若网络或下游播放器持续停滞，先检查通话状态，再排查终端链路，不要重放旧通话的音频。
- 挂断时立即停播并释放通话资源。利用 WebSocket 的有序传送，终端只保留上一通电话的标识和未结束片段的字节计数，丢弃迟到的回执、控制消息和该通话已声明的音频，不再向播放器转发。收到下一通电话的 `dial` 或 `ringing` 后清除这份记录。未知通话、重复拨号以及没有对应 `play` 的音频仍会触发协议错误。

## 自适应上行

终端只在收到 `stream.flow.adaptiveUpload: true` 或活动通话的 `flow` 配置明确启用后调整目标。协商过窗口控制但没有这个开关时，仍使用固定窗口，不发送新控制消息。若中途关闭此开关，立即恢复固定目标并丢弃旧延迟样本。终端硬上限为 16 帧，云端可用 `uploadFrames` 选择 4 至 16 帧之间的较小上限。窗口只限制未确认数据，采集后可发的帧立即发送，不等待攒满。

1. 以协商上限启动。用本机单调时钟记录最近 16 帧的发送时间，无需同步网关与云端时钟。每次累计 `captured.frames` 向前移动时，以该批最后一帧的发送时刻计算回执延迟，避免计入等待合并本批前几帧的时间。重复回执不参与计算。
2. 取得三个延迟样本后，以最近八次回执的最大延迟计算所需帧数。目标为四帧确认批次，加上峰值延迟除以 20 ms 向上取整后的帧数，再留一帧抖动余量。结果向上对齐偶数并受协商上限约束。发生延迟尖峰后保留最多八次回执的余量，回执中断时不扩窗。
3. 仅在实际目标变更时，于下一帧前发送一次 `{"type":"uplink","callId":"...","frames":6}`。该值表示可在途帧数，不代表实际积压。上行超限后保留本地打断检测，等待有效确认释放额度，再通过 `gap` 报告缺口。
4. 假定每 4 帧返回累计确认，硬上限 16 帧。在本地时钟模拟中，稳定回执延迟为 10、50、100、200 ms 时，目标分别收敛为 6、8、10、16 帧，每种设置各发送 64 帧，未触发丢弃。真实网络长时间超过窗口可容纳的延迟时仍可能丢帧。上线前请对照服务端上行缺帧计数验收。

在源码仓库根目录运行 `python3 -B tests/sim_gateway.py -v` 可以用伪串口和子进程数据管道验证接线逻辑、上传拥塞、下行窗口及停播行为。首次上线仍需真实设备验证声卡方向、回声、网络切换和对端听感。

## 本地播放管道对照

在源码的 `sdk/sim` 目录运行 `.venv/bin/python -B bench_playback.py`，需安装 FFmpeg 和本包依赖。程序使用一秒单声道 24 kHz、16 位全零数据，分别以 WAV 和裸 PCM 投递，8 KiB 固定窗口，每块最多 2 KiB，收到累计确认后续发。两组均用读取标准输入的同一个 Python 子进程替换 `aplay`，不接入声卡或电话。WAV 路径用真实 FFmpeg 转为 16 kHz，直通路径保留 24 kHz。每条路径预热一次，再交替测十对，逐次检查完成回执、确认的输入字节与收到的输出字节。

在 Python 3.12.14、FFmpeg 7.1.5 的测试环境中，从调用 `play` 到接收子进程首次从管道读到数据的中位数为 WAV 81.615 毫秒、PCM 直通 9.316 毫秒。原始读数见同目录 `bench_playback.json`。该时间包含子进程启动开销，不含模型、网络、声卡和蜂窝线路。实际在 `plughw` 做转换的成本须另行测试。

## 已接通线路的故障转移

0.5.0 增加可选的 `SIM_HANDOFF=1`。仅在云端所有实例已连接同一租约服务、设备绑定开启 `handoff` 且业务允许人工接管时启用。WSS 代理须转发 `X-ServiceCat-Handoff` 和 `X-ServiceCat-Resume`，禁止在代理日志记录任何凭据。

收到一次性票据后，已接通的物理线路遇到网络中断时可以在 12 秒内尝试重连接入另一节点。网关保持 AT 串口独占，重新核对 CLCC 活动行。票据、旧媒体和通话身份不会写入本地文件。恢复成功后进入新节点的人工会话，旧音频和工具不会重放。没有票据、不支持恢复、超时或验证失败时不会发起新拨号。硬件断电、网关进程退出或串口故障无法靠此功能恢复。
