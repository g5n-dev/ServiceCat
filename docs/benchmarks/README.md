# ServiceCat 本机性能复测

[简体中文](../../README.md#性能实测) · [English](../../README.en.md) · [日本語](../../README.ja.md) · [原始结果](local.json) · [重新计算汇总](summarize.mjs)

[意图、槽位与流程回放](../dialogue-replay.md)的[本机读数](dialogue-replay.json)包括 500 轮回放、只更新其他会话时的开销，以及与主线构建对照的实时输入耗时和页面资源体积。构建后可用 `npm run bench:dialogue` 单独复测回放。

多意图回放用 `npm run bench:dialogue -- --nested`，合成 200 轮、800 个任务，并把事件窗口限制在 3,000 条。脚本独立计算步数，还会核对早期审批状态、末轮分派序号、旧轮展开状态、回放末尾和每次选择。每轮先测 20 次选择到第二次帧回调的耗时，再预热 8 次、记录 40 次选择和同步布局耗时。查看[对照方法与数据](../interaction-performance.md#切换多意图)。加上 `--motion` 可启用动效。复查事件边界时分别运行 `npm run bench:dialogue -- --nested 120` 和 `npm run bench:dialogue -- --nested 121`，第一轮从 24 步变为 20 步，仍保留全部分派回执。另见[浅色星图布局对照](knowledge-nebula.json)，可用 `node scripts/bench-nebula.mjs` 单独检查几何结果。

[订单写入与评测报告](../intent-mixed.md)附有[正式评测分段计时与 Chrome 传输对照](intent-mixed.json)，包含并发运行和其他验收结束后的两组结果。

第 10 轮新增[批量共享指代真实规划基准](../intent-batch.md)与[三轮原始/中位数结果](intent-batch.json)，覆盖展开、歧义、在途竞争和 5/50/200 条历史，并带正确性哨兵。

粒子专项[三轮浏览器与 Node 原始结果](particle-perf.json)记录 120 帧前段、1,080 帧排空、120 帧后段、longtask 归因、GC 后堆和清理快照。Node 纯数学基准与真实 Chrome RAF 分开列示；复跑入口为 `scripts/bench-particles.ts` 和 `tests/particle-perf.spec.ts`，通过 `PARTICLE_PERF_ARCHIVE=docs/benchmarks/particle-perf.json` 写入归档。

12 月 26 日新增[远端语音和并发对照](../voice-remote-review.md)与[分组计时](voice-remote.json)。以下保留初版基线。

本次[工作台、意图和实时语音复测](../interaction-performance.md)使用 Linux、Node 24 和 Chromium。原始读数见[性能记录](iteration/)、[浏览器交互](interactions.json)和[实时更新](live-ui.json)。从项目根目录执行 `npm run verify:iteration`，每次都会新建结果目录。

## 知识检索与重排

[检索复测说明](../knowledge-rag-benchmark.md)列出了固定的对照版本、输入和复测命令。[词法检索](knowledge-rag-index.json)记录五组交替查询的逐次耗时。[双路检索与重排](knowledge-rag.json)记录 BQ 中文配对的前五命中、MRR@5、P50 和 P95，以及合成图谱的命中和扩展上限。配对命中衡量目标文档能否进入候选，最终答复需要另行评审。

在仓库根目录运行 `node --import tsx scripts/bench-knowledge-rag.ts` 即可用合成数据检查本地路径。默认对照是同版本的回退模式。复现归档结果还需独立的历史代码、指定版本的 BQ 样本和冻结向量。两种运行方式均不调用外部知识库。

## 历史基线

这 18 组性能数据随[首版公开代码](https://github.com/g5n-dev/ServiceCat/commit/8b74b5f7f44b7fabcdbe7055d855351f6509d8dc)发布。加入训练标注后，另用 [`7d25ecb`](https://github.com/g5n-dev/ServiceCat/commit/7d25ecbc1e7258d657b2385cfd257becaede1e39) 的干净副本做了构建、架构、Node 和浏览器测试。[验证记录](verification.json)包含环境、命令、通过和跳过项、构建警告及训练模块覆盖率。性能图表由原始结果复算，本次验证没有重新压测。

2026-12-16 在同一台 Apple M2 Pro 上依次测量 HTTP、语音识别和浏览器交互。机器有 10 核 CPU、32 GiB 内存，运行 macOS 26.3 arm64、Node.js 25.8.0、Chrome 159.0.8154.59、Rust 1.98.0。每个条件独立运行三轮。首页中每列都取三个单轮统计值的中位数。每轮的分位数采用[最近秩](../../scripts/bench-stats.ts)。未混合不同层级的延迟。

在项目根目录运行 `node docs/benchmarks/summarize.mjs` 可离线检查样本数量并从 18 份记录重新计算表格。若要重新采集，先执行 `npm ci` 和 `npm run build`，再按下列步骤操作。复测使用临时数据目录，不需要生产接口或计费模型。

## HTTP 吞吐与延迟

[回环 HTTP 脚本](../../scripts/bench.ts)每轮启动独立的客户端子进程，使用临时 SQLite、业务规则和示例订单。串行预热 30 次意图预览后，分阶段创建 400 个会话、发送 400 次临时意图预测、提交 400 条正式消息。首页只列 `messages` 阶段，包含请求、JSON 编解码及服务处理。并发数是闭环客户端同时发起请求的上限。每轮另存建会、预测、服务端分段和最慢 5% 的耗时构成。

```sh
bash <<'BASH'
for group in '1 16 64 multi' 'multi 64 16 1' '16 1 multi 64'; do
  for c in $group; do
    if [ "$c" = multi ]; then
      npm run --silent bench -- 400 16 --nested --split
    else
      npm run --silent bench -- 400 "$c" --split
    fi
  done
done
BASH
```

上述循环使用 Bash。普通查询每轮校验 400 项任务，核对唯一标识、会话对应关系、回复及订单状态。复合请求每轮校验 1,200 项任务，包含 800 项已完成操作和 400 项未执行的待审批撤单。所有轮次均检查订单未被误改。

| 每轮 400 个会话 | 请求/秒，按轮次排列 | P95，按轮次排列 |
| --- | --- | --- |
| 查单 · 并发 1 | 1,236 / 1,216 / 1,256 | 1.20 / 1.47 / 1.15 ms |
| 查单 · 并发 16 | 1,598 / 1,555 / 1,501 | 17.88 / 18.16 / 19.14 ms |
| 查单 · 并发 64 | 1,591 / 1,594 / 1,570 | 41.66 / 41.65 / 43.31 ms |
| 复合请求 · 并发 16 | 663 / 729 / 738 | 42.65 / 39.83 / 39.38 ms |

三轮中，64 并发的吞吐量和 16 并发的观测范围有重叠，但 P95 均更高。这里的短时测试无法推出稳定生产吞吐量。持续负载、真实数据库规模、企业工具和公网延迟需要分开验证。

## 从点击到页面可见

[Chrome 脚本](../../scripts/bench-browser.ts)使用生产构建，窗口 1280 × 800。4 组访客与坐席各有独立的浏览器上下文。每个方向每组先预热 3 次，再执行 25 次，每轮每个方向 100 条样本。计时从发送按钮点击开始，在目标页的动画帧内检查新消息、预期内容、可见性和中心点遮挡。每轮核对 4 个会话、116 项任务和 456 条消息。登录、打开页面和接管过程均不计时。

```sh
for run in 1 2 3; do
  ./node_modules/.bin/tsx scripts/bench-browser.ts 25 4
done
```

| 页面 P95 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
| --- | ---: | ---: | ---: |
| 自动查单 | 48.8 ms | 49.2 ms | 48.7 ms |
| 访客发给坐席 | 54.3 ms | 58.2 ms | 57.7 ms |
| 坐席回复访客 | 58.1 ms | 54.0 ms | 55.3 ms |

## 本机 Whisper

[转写基准](../../scripts/bench-voice.ts)通过 macOS Tingting 生成三句 16 kHz 单声道 PCM16 中文录音，按顺序循环输入 Whisper base 多语种模型。使用带 Metal 的 release 构建，同一进程连续运行三轮。每轮先预热一次，再串行测量 15 次。去掉标点和空白后，45 次转写均与脚本文字一致。这三句合成语音无法代表真实呼叫中心准确率。

在已安装 Rust、Clang、CMake、FFmpeg 和 Tingting 的 Apple Silicon Mac 上，用第一个终端启动专用服务。端口已占用时，两处端口号需一起更换。

```sh
npm run voice:prepare
bash scripts/rust.sh build --locked --release --features metal
voice/target/release/servicecat-voice .data/models/ggml-base.bin 49628
```

另一个终端运行

```sh
for run in 1 2 3; do
  SERVICECAT_VOICE_PORT=49628 npm run --silent voice:bench
done
```

[Rust 接口](../../voice/src/providers.rs)返回的 `durationMs` 计入接收录音、解码和推理。三轮中位数均为 96 ms，各轮最大值依次为 108、109、109 ms。采音、断句、对话生成、语音合成和听到回复前的播放等待均在此计时范围之外。

[历史性能与长会话](../performance-2026-12-15.md) · [服务端和浏览器验证](../verification.md)
