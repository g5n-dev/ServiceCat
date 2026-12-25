# 语音打断与内存检索的复测

对照为 [da74ea9](https://github.com/g5n-dev/ServiceCat/commit/da74ea9331c49aa187b13937f4a9f24964d5ffac)，Linux x64，Node 24.22.3。以下是本地一轮串行运行的结果。没有访问商业语音模型或实体 SIM 设备。可复现的判定条件是字节、顺序、权限、容量和结果一致性。宿主负载会影响耗时，倍数不作为合并门槛。

## 在旧请求仍在生成时再次说话

用本地千问协议 WebSocket 模拟迟迟不返回首块音频的提供商。第二句为 1 秒有声帧加 480 ms 静音，每帧 20 ms。在第 3 帧达到起话阈值时开始计时。每侧预热一次、交替五轮。脚本检查只取消旧生成、第二轮上传内容逐字节相同、旧回答不会混入播放或历史。

| 中位数或计数 | 基线 | 本次 |
| --- | ---: | ---: |
| 检出起话至上游收到新 PCM | 1,429.260 ms | 2.747 ms |
| 话段结束至上游收到提交 | 8.730 ms | 2.196 ms |
| 话段结束前开始上传 | 0/5 | 5/5 |
| 每轮上传的 PCM | 47,360 B | 47,360 B |

基线在起话时仍看到上一个请求占用，退回整句缓冲。新调度器取消旧输出后即可开放上行。这项差距包含等待整句结束的时间，随句长、网络以及握手耗时变化。另一轮同条件测得 1,422.987 → 6.610 ms。两轮均不包含恢复推理、终端静音或用户听到下一句的时间。不要拿它推断全链路加速比。用 [Pipecat 对照](pipecat-comparison.md)检查控制语义，不跨框架换算吞吐。

## 弱网与小分片

两侧都用 2 KiB 发送额度，预先放入 64,000 B 已解码 PCM，经过媒体 SDK、环回 WebSocket 和累计消费回执，15 次中位数。首块不等攒包。后续只合并已到达且每块不超过 240 B 的碎片，每次最多 2 KiB。

| 分片 | 写入次数 | 到最终回执 | 首次写入 |
| --- | ---: | ---: | ---: |
| 16 B | 4,000 → 33 | 27.480 → 1.247 ms | 0.965 → 0.393 ms |
| 64 B | 1,000 → 33 | 6.871 → 0.879 ms | 0.314 → 0.143 ms |
| 240 B | 296 → 91 | 3.921 → 1.922 ms | 0.190 → 0.108 ms |
| 960 B | 96 → 96 | 2.122 → 1.673 ms | 0.107 → 0.119 ms |

16 B 的极端碎片减少了约 121 倍写入。常规 20 ms 帧的次数不变，首写波动约 12 µs。实际慢消费和存储阻塞使用下方独立网关脚本测试，观察 `firstMs`、`stopMs`、`peakBytes`、`lateBytes`。没有精确到字的终端播放回执。

本机 Rust 音频服务按整帧处理 16 kHz PCM，10 轮各 20,000 个 20 ms 包，含预览的单包耗时中位 534.5 → 284 ns。本机 Whisper base 对固定 20 秒噪声解码，断连后由编码入口和计算回调检查请求级取消标记。单热解码器、每组 3 次，10 ms 后取消时剩余等待中位 1,075.02 → 6.56 ms，100 ms 后取消时 987.19 → 930.71 ms。正在执行的计算图可能仍需接近一秒，模型释放不是终端停播的前置条件。已发出的最终识别在打断后有独立的历史回填窗口，主动断连和历史收尾适用不同的计时起点。

## 向量与图谱

每个知识索引持有自己的内存向量，不引入新服务。相同型号和数字约束的桶内，至少 128 维且非零项不超过维度的 1/64 时保存有序坐标与权重。过正阈值至少需要一个同号乘积，按坐标和符号建立倒排，完整点积仍计算负项。稠密行直接打分。并集按原插入次序消除并列分数的差异，2,000,000 维的总预算按未压缩大小计算。查询工作区同步使用，退出时清零。图谱仅保留每个顶点可能访问的前 128 条边与一条截断证据，跨库候选超过 8 个时向重排层报告截断。

合成私有词包为 1,500 × 512 维，每行 1–4 个带符号非零值或全稠密，阈值 0.75。逐一比较新旧结果，预热 4 批，交替测 16 批。仅测 `semanticIndex.search`，包含编码与结果物化。

| 输入 | P50，µs | P95，µs | 索引常驻估算，MB |
| --- | ---: | ---: | ---: |
| 单词稀疏 | 661.577 → 5.368 | 761.937 → 38.598 | 7.44 → 1.48 |
| 两词组合 | 688.016 → 7.662 | 871.183 → 32.419 | 7.31 → 1.35 |
| 稠密 | 673.515 → 657.040 | 747.026 → 745.944 | 7.30 → 7.24 |
| 受约束单标签桶 | 5.178 → 2.213 | 6.420 → 3.125 | 7.58 → 1.28 |

常驻估算为显式 GC 后堆与数组缓冲区差值，不代表 RSS。稠密建索引本轮 18.25 → 30.15 ms，重复测量中 P95 有升有降。没有证据表明常规稠密嵌入能获得稀疏词包的加速。若改用近似检索，应先在目标领域验证漏召、过期版本、内存预算与重建时间。

在[同一冻结 BQ 词包](knowledge-rag-benchmark.md)上，新旧混合检索均为 914 个正例中首位命中 87、前五命中 174、MRR@5 为 0.130015。索引优化保持了本次测量的排名指标，没有提高该数据集的召回率。

## 复测

从仓库根目录执行，需完整 Git 历史和当前锁文件的依赖。只加载可信的基线代码。常规 CI 保存前三组的 JSON 原始样本。公开 BQ 配对和词包按[数据准备](semantic-recall.md#复测)单独准备。

```bash
set -euo pipefail
base=$(mktemp -d)
trap 'rm -rf -- "$base"' EXIT
git archive da74ea9331c49aa187b13937f4a9f24964d5ffac | tar -x -C "$base"
cmp package-lock.json "$base/package-lock.json"
ln -s "$PWD/node_modules" "$base/node_modules"
node --import tsx scripts/bench-voice-preemption.ts "$base"
node --import tsx scripts/bench-realtime-fragments.ts
node --expose-gc --import tsx scripts/bench-vector-index.ts "$base"
node --import tsx scripts/bench-media-flow.ts --baseline-dir "$base" --same-policy --runs 5
node --import tsx scripts/bench-media-flow.ts --baseline-dir "$base" --same-policy --runs 5 --scenario sustained --onset-delay-ms 80
node --import tsx --test tests/{voice-lanes,voice-observer,sim-preemption,sim-late-transcript,sim-pipeline,recognition,vector-index,knowledge-graph-index}.test.ts
(cd voice && cargo test --locked --release --bin servicecat-voice -- --include-ignored --nocapture --test-threads=1)
```
