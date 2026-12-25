# @servicecat/media-flow

为有序字节流提供消费确认、分片、暂停、取消和超时控制。适用于发送端远快于接收端的场景。每个播放片段单独创建一个实例。仅依赖标准运行时 API，不依赖 ServiceCat 的会话、设备或 WebSocket 实现。

## 独立打包

使用 Node.js 22.16 或更新版本。从已安装依赖的仓库根目录运行以下命令。也可以将本目录复制到单独的项目，先在目录内执行 `npm install` 安装构建工具，再运行 `npm pack`。

```sh
cd sdk/media-flow
npm pack
```

生成的压缩包包含 ESM JavaScript、类型声明与本文档。下游应用可安装本地压缩包。

```sh
npm install ./servicecat-media-flow-0.2.0.tgz
```

## 在应用中接线

以下示例使用 Node 风格的异步写入回调。应用先验证连接、通话和片段归属，再将有效回执交给相应实例。接收方应在真正消费数据或写入有界下游缓冲区后确认，确认频率须高于窗口耗尽的速度，至少在窗口满时确认一次。

```ts
import { createDownlink } from '@servicecat/media-flow'

const clip = new AbortController()
const stream = createDownlink({
  windowBytes: 8192,
  adaptive: true,
  initialBytes: 2048,
  signal: clip.signal,
  write: (chunk) =>
    new Promise<void>((resolve, reject) => {
      socket.send(chunk, (err) => (err ? reject(err) : resolve()))
    }),
})

// 由接收确认事件调用
function onConsumed(total: number) {
  if (!stream.consumed(total)) clip.abort(new Error('Invalid acknowledgement'))
}

// 由播放控制事件调用
function onPause(paused: boolean) {
  stream.hold(paused)
}
function onInterrupt() {
  clip.abort()
}

// 逐段读取。取消时另行通知接收方清空该片段、终止上游数据源。
for await (const data of source) await stream.send(data)
console.log(stream.stats())
```

## 契约与容量

- `send(data, deadline?)` 串行调用。等待本次发送完成再从上游拉取下一块，实例不维护积压队列。通过视图拆包，不复制完整输入。调用方须保证缓冲区在发送期间不可变。为控制进程内存，上游也应分块产出，避免传入超大的完整文件。
- 正窗口的分块上限为 2048 字节，实际大小取剩余输入、剩余窗口和分块上限的最小值。`windowBytes = 0` 用于兼容无消费确认的接收方，分块上限为 16384 字节，只等待每次写入回调。窗口按字节计量。选型时考虑编码码率、网络往返时间和允许的延迟。
- `consumed(bytes)` 接收从该片段首字节开始的**累计**消费量。重复或滞后回执不增加额度。非安全整数、负值、超过已提交量、未启用确认、实例已取消或写入失败后返回 `false`。消费确认可早于写回调。传输层写回调只表示本次写入被接受。播放完成需由接收方另外报告。
- `hold(true)` 阻止提交下一片，`hold(false)` 在有额度时恢复。暂停、等待额度或写入回调持续无进展达 `stallMs` 后发送失败，默认 10 秒。空闲时不保留计时器。建议在应用层设置整段截止时间和最终播放回执超时。
- 取消实例信号或本次调用的截止信号会结束等待。取消无法撤回已交给操作系统或解码器的数据。发生写入错误、在途取消或超时后，丢弃该片段的实例，避免旧写入与新片段混用。控制消息要能独立处理，接收方仍需支持本地打断。
- `stats()` 返回已提交的 `sentBytes`、已确认的 `consumedBytes`、最大未确认量 `peakBytes` 和暂停或等待额度的累计毫秒数 `waitMs`。等待写回调的时间不计入 `waitMs`。兼容模式下消费量和未确认峰值均为 0，表示无测量。以上数值不代表声卡缓冲、听感延迟或完整进程内存。

## 自适应下行

`windowBytes` 是协商的硬上限。SDK 默认关闭 `adaptive`，省略 `initialBytes` 时沿用从上限起步的行为。启用 `adaptive` 后，可将 `initialBytes` 设为 `min(2048, windowBytes)` 到 `windowBytes` 之间的安全整数，包含两端。它限制允许在途的字节数。即使首个输入只有几十字节，发送端也会立即提交。

在正窗口下，发送端仅在窗口填满时记录一次累计末端位置及提交时间，等接收方确认到该位置后再调节。测量包含传输、排队、下游消费和确认返回的时间。整个过程只保留一个测量点，不为每帧建表。

| 满窗末端的确认耗时 | 下一目标 |
| --- | --- |
| 至少 240 ms | 减半并向下取整，最低为 `min(2048, windowBytes)` |
| 超过 80 ms 且不足 240 ms | 保持原值 |
| 至多 80 ms | 增加 1024 字节，最高为 `windowBytes` |

上述示例从 2 KiB 起步，连续六次满窗快确认后依次升至 3、4、5、6、7、8 KiB。随后两次慢确认可降回 2 KiB。已经发出的数据不会撤回。若在途字节暂时超过新目标，发送端等待累计确认继续向前推进。有空余才允许提交下一块。只有新的满窗样本才会触发下一次调整。重复、滞后回执以及没有填满窗口的零星消息不会独立调节目标。暂停时取消当前计时，避免将人为暂停记成慢链路。

**接收方必须能够在最小目标内推进确认。** 建议每次成功写入有界消费管道后立即报告累计字节数，包括尾部小块。若必须攒满 8192 字节才能确认，保持固定窗口或先调整回执策略。无消费确认的兼容模式不参与自适应。

`stats().targetBytes` 表示当前发送目标，`adjustments` 表示目标实际变化的次数。`ackMs` 是最近一次完整测量的毫秒数，按整数显示，尚无样本时省略。阈值判断使用取整前的值。高往返延迟、持续高码率的线路需要额外检查播放是否断续，必要时对照固定窗口。

在 ServiceCat 中，外接语音终端协商 `flow-v1` 后，每个下行片段默认从 2 KiB 起步，协商上限仍为 8 KiB。`sim.delivery` 和 `sim.interrupted` 事件提供 `initialBytes`、`targetBytes` 和 `adjustments`。设置服务端 `SERVICECAT_SIM_PROGRESSIVE=0` 可恢复从 8 KiB 起步，仍允许慢确认触发缩窗。这个开关也会关闭渐进式文本分批。独立 SDK 不读取此环境变量。

## 验证

在 ServiceCat 仓库根目录运行以下命令。

```sh
node_modules/.bin/tsx --test tests/media-flow.test.ts tests/sim-flow.test.ts
node --import tsx scripts/bench-media-flow.ts --full-start --runs 3
```

`--full-start` 在同一版服务上分别用 8 KiB 和 2 KiB 起步，两侧都开启消费确认、关闭文本分批。默认对照组为无确认的旧协议。比较峰值积压、首帧时间和打断时间时，同时检查已消费量。小窗口能限制首段积压，也可能减少快端在短时间内收到的数据。脚本使用本地模拟终端，测量不到真实声卡的停播时间。
