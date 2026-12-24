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

通过服务管理器的私密环境配置注入 `SIM_TOKEN`，与云端设备令牌保持一致。独立工作区使用带租户前缀的终端 URL。默认不允许外呼。确有授权时，用逗号分隔 E.164 号码配置 `SIM_ALLOW_DIAL`，云端设备也须授权相同的号码。测试先使用获准的入呼。断线后终端尝试挂断，并每三秒重新连接，不自动重拨。意外断电时需要独立确认硬件通话状态。

如果已收到独立安装包，使用下列命令安装并检查环境。在配好上述参数和令牌后运行 `.venv/bin/servicecat-sim`。离线部署还需要在安装目录准备兼容的 pyserial 和 websockets 依赖包。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install ./servicecat_sim-0.2.0-py3-none-any.whl
.venv/bin/python -m pip check
```

已有部署可保留 `python gateway.py`，需同时复制 `servicecat_sim/` 目录并安装 `requirements.txt`。构建可交付安装包时执行 `python -m pip wheel . --no-deps -w dist`。本包无需 ServiceCat 服务端代码。嵌入其他 Linux 服务时使用 `from servicecat_sim import Modem, bridge`。在已鉴权的 WebSocket 上发送能力声明 `{"type":"capabilities","pause":true}` 后，调用 `await bridge(ws, Modem(serial_port), allowed_numbers)`。连接方负责鉴权、禁用重定向、握手前检查 SIM 及串口状态和断线后的资源回收。参见 `servicecat_sim/cli.py`。

## 推拉流与停播

- 客户端升级时发送 `X-ServiceCat-Media: flow-v1`。反向代理需要保留这个请求头。仅当云端 `stream` 带有 `flow` 时才启用窗口控制，否则保持旧协议。旧协议没有本地抢话保护和信用窗口。
- 上行每 20 ms 采集 640 字节单声道 PCM16。独立写任务发送帧，写阻塞时只留一个最新待发帧。未确认数达到云端给出的 `uploadFrames` 后继续本地检测并丢弃新网络帧。收到 `captured` 释放窗口后，下一帧前的 `gap` 消息报告丢失帧数。云端须作话段隔离，不能拼接破损录音。
- 下行按 `windowBytes` 限制待处理数据，解码器写入并完成 `drain` 后反馈累计 `consumed.bytes`。暂停时停止反馈。这个数值不代表对方已听到的字节数。进程与内核管道、解码器和 ALSA 的缓存需分别测量。
- 仅当服务端授予 `immediate` 时，本地使用相同的起话门限和持续时长，在判定起话后直接终止当前播放进程并丢弃该段迟到数据，无需等待服务端往返。可用时 `barge.stopMs` 记录判定至播放器进程退出的时间，排除起话检测时长、声卡和运营商缓冲。`semantic` 模式由云端判定是否恢复，`off` 不触发本地打断。活动通话可接收 `flow` 热更新。
- 媒体写操作连续三秒未完成会结束本次连接。若网络或下游播放器持续停滞，先检查通话状态，再排查终端链路，不要重放旧通话的音频。

在源码仓库根目录运行 `python3 -B tests/sim_gateway.py -v` 可以用伪串口和子进程数据管道验证接线逻辑、上传拥塞、下行窗口及停播行为。首次上线仍需真实设备验证声卡方向、回声、网络切换和对端听感。
