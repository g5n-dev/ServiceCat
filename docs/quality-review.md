# ServiceCat 代码审查与轮次编排

> 本页保留审查时的结论和行号。[后续实现与验证](streaming-runtime.md)覆盖下文的轮次拆分、历史分支、设备归属、增量语音、页面拆分与知识索引。

**结论**　存在职责混杂和边界失效。风险最高的地方是工具执行权、打断期间的状态归属、语音候选的数据范围。已修复下表中列出的复现路径。会话主循环、任务事务、历史状态重建和设备归属仍然需要收敛。

本次按仓库的 2026-12-24 UTC 记录，先审查 `59ba263..93b3f77` 的 36 次提交，涉及 168 个文件，新增 16,343 行、删除 750 行。随后对问题修复和新能力再做复测。代码复测点为 [38c0e56](https://github.com/g5n-dev/ServiceCat/tree/38c0e56b97338ba15fc5bb8119839c8b8dda209c)。重点追踪授权、回滚、异步交错、语音与热路径。依赖检查覆盖生产 JS/TS 源文件，Python 设备端另做协议测试。该范围不等于逐行审计全部语言、依赖和部署环境。

## 哪些问题已经证实

P1 表示可能越权、错执行、丢失关键交互或错误合并数据。P2 表示资源、诊断或隔离问题。优先级是这次审查的判断。复现均发生在受控测试环境。

| 优先级 | 复现及影响 | 修复与检查入口 |
| --- | --- | --- |
| P1 | 只开放物流查询时，转人工规则可间接规划订单查询。主题筛选还会把背景单号视为客户明确指定的单号，错误产生撤单审批。未发现绕过审批直接撤单 | [范围判定](../server/brief.ts)、[意图规划](../server/intent.ts)和[旧任务复核](../server/taskPlan.ts)都校验实际能力。保留背景来源，换话题后停止沿用。见[会话策略测试](../tests/session-brief.test.ts) |
| P1 | MCP 初始化和实际调用之间撤销授权，旧实现仍发出第三个请求 | [连接器](../server/tools.ts)每次异步握手后重新检查任务与当前配置。拒绝后不提交 `tools/call`。[回环验证](../tests/runtime-tools.test.ts)覆盖撤权。已到达外部系统的写请求仍需幂等键和人工核实 |
| P1 | 问候清单为空或有待补参数时，实时问候候选依然收到音频。迟到候选还可能沿用旧会话 | [仲裁器](../server/simArbitration.ts)先筛选，识别后再判定，候选返回时复查消息、意图和策略。未采用内容不进播放和历史。见[资格测试](../tests/sim-eligibility.test.ts)、[回环验证](../tests/sim-realtime.test.ts) |
| P1 | A 的识别晚于 B 的起话，A 会解除 B 的暂停。接管后旧播报仍在继续。网关可在未消费完时提前报告完成 | [播放控制](../server/simPlayback.ts)分开清队列、解除暂停和中止整段。[通话协调](../server/simMedia.ts)在手动操作提交后只中断目标会话。完成回执必须匹配片段与累计字节。见[并发与回执](../tests/sim-flow.test.ts) |
| P1 | 模拟慢链路下，缺帧通知能不断抢占下一帧。播放器提前退出后，父进程持有管道使解码器等待 | [采集](../sdk/sim/servicecat_sim/media.py)合并控制通知并发送新帧。[播放](../sdk/sim/servicecat_sim/playback.py)监督子进程并关闭多余句柄。见[设备测试](../tests/sim_gateway.py)。挂断前尚未上报的末尾缺口仍可能未计入统计 |
| P1 | 使用相同追踪编号的不同租户或会话被合并。ASR 排队与识别重叠，迟报首帧可能早于根跨度 | [性能汇总](../server/performance.ts)使用租户与会话边界。[OTLP](../server/otel.ts)修正时间归属并对丢弃计数。见[真实 HTTP 接收器测试](../tests/performance.test.ts) |
| P2 | 从旧轮次分支会恢复已撤回或已被竞争意图取代的请求。预取撤回事务拒写后，内存快照和持久状态不一致 | [分支重建](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/sessionFork.ts)和运行时共享撤回范围。缓存只在提交后更换。见[事务及打断回归](../tests/turn-lifecycle.test.ts) |
| P2 | 智能体专属并发占满后，后面仍有可用额度的任务无法启动 | [队列](../server/taskQueue.ts)只管理就绪顺序与分组额度，按在途任务重算。共享上限取默认和专属额度的较大值。见[双向阻塞回归](../tests/task-dispatch.test.ts) |
| P2 | 长参数导致无关保存读取所有历史大结果。校验器退出缓存后，编译器仍持有历史函数。ASR 与 TTS 日志还会重写会话 | [结果摘要](../server/lazyResult.ts)对长元数据使用固定长度摘要。[校验器](../server/toolValidation.ts)按 64 条或 512 KiB 定义源轮换编译器。语音观察单独追加。见[大结果](../tests/lazy-result.test.ts)、[定义缓存](../tests/connector-schema-cache.test.ts)、[网关落库](../tests/performance-voice.test.ts) |

## Harness 与多模型路由是怎样协作的

借鉴 DeepSeek 官方 Harness 的[事件分层与轮次生命周期](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/docs/architecture.md)和[作用域内的工具定义与执行限制](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/docs/subsystems/tools.md)。ServiceCat 沿用现有 TypeScript 运行时和 SQLite 事务，没有引入 Cordis、任意脚本插件或第三方 Harness 运行依赖。每个工作区各自持有编排实例。预览只读，业务任务经注入的创建和等待接口调度。

| 控制点 | 状态所有者 | 对实际交互的影响 |
| --- | --- | --- |
| 决定本轮回复来源 | [语音仲裁](../server/simArbitration.ts) | 级联由工作区 ASR 确认输入。端到端可直接回复或按策略交接终稿。工具由工作区执行。级联另可启用实时问候候选，业务轮无需等待候选超时，但候选服务仍可能收到整段音频并计费 |
| 向模型提供历史 | [历史投影和候选记录](../server/voiceRouting.ts) | OpenAI 直通默认 6 条，受控路由与级联的问候候选默认 0 条。设备绑定的 `historyLimit` 可设 0 至 6，最多从最近八条消息取已完成的用户与助手文字，每条截到 600 字符。千问当前只发送本段。历史为零时，有资格的模型仍接收当前音频 |
| 预取与共享 | [轮次编排](../server/turnHarness.ts)、[快照](../server/turnPrefetch.ts) | 同一轮连续 40 次相同订单转写只扫描订单表一次。修订沿用最早来源，五秒计时不刷新。过期、实体或源状态变化会重取。撤权、停用、审批要求和沙盒隔离仍有效。预测不发外部请求 |
| 生效与回滚 | [会话](../server/runtime.ts)、[任务](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/tasks.ts) | 输入提交后才创建正式任务。只有选中的路径能提交回复。中断先保存已发生的调度，再释放临时引用。每个工作区至多 128 个临时假设，每轮保存最近 32 条调用摘要 |
| 调试与续聊 | [轮次详情](../web/TurnTools.tsx)、[分支](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/sessionFork.ts) | 查看路由原因、候选状态、耗时、共享历史条数、预取来源修订与执行任务。分支可改背景与沙盒订单继续交互。不能把候选的音频、凭据或旧审批复制为可执行授权 |

**验证一轮**　进入「轮次观测」，选择一条有两次相同临时转写的订单查询。详情应显示「沿用预取 v1」、首次调度和同一任务的结果。若查单变成撤单，确认旧预取作废，新的写意图等待批准。再从该轮前一个节点创建分支，覆盖沙盒订单后续聊，确认原会话与原订单不变。语音路径使用「语音仲裁」核对模型和理由。事件轮转后仍可从原输入的员工摘要恢复详情，旧版缺少的耗时显示为空。

## 审查时尚未拆清的职责

生产依赖检查覆盖 358 个模块，含 56 个共享模块、98 个服务端模块、197 个 Web 模块、6 个 JS/TS SDK 模块及一个浏览器工作线程。跨层违规和各类环为零。仍有 13 个千行以上模块，其中 12 个在 Web 端。文件长度用于定位复核对象，职责判断依据是同一处代码承担的变更原因。

| 优先顺序 | 未收敛的责任 | 建议的下一道边界和验收方法 |
| --- | --- | --- |
| 1 | [runtime.send](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/runtime.ts#L224) 仍串联接收、撤回、意图事件、工具响应、模型流和失败恢复。[tasks](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/tasks.ts) 同时负责依赖、审批回执、重试和事务 | 先拆纯回复决策与任务状态转换。保留同一提交边界。用写入拒绝、交错取消、进程恢复对比事件次序与副作用次数 |
| 2 | [历史分支](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/sessionFork.ts) 仍会用当前部分规则解释过去话术。规则升级后历史决定可能偏移 | 落库当时的意图关闭事件和策略版本，在同一历史节点分别验证原状态还原与新策略试算 |
| 3 | [设备管理](../server/sim.ts) 保留单进程设备归属。[实时适配器](../server/realtime.ts) 等待整段音频及完整转写，单回复可达 4 MiB。流控窗口不能限制模型端累计内存 | 多实例先验证设备所有权、过期与防双拨，再试验带取消确认的增量交付。先实测端上首声和尾音，再决定是否放宽等待策略 |
| 4 | [Operations](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/web/Operations.tsx) 1,722 行，混合任务、轨迹、回放和评估。[Studio](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/web/Studio.tsx) 1,706 行，混合智能体、意图、策略与发布。[知识服务](https://github.com/g5n-dev/ServiceCat/blob/38c0e56b97338ba15fc5bb8119839c8b8dda209c/server/knowledge.ts) 混合索引、发布和接口 | 沿既有路由拆页面，按需加载，同时验证深链、返回焦点、语言和窄屏。知识索引单独验证构建时间和发布一致性 |

已切出的独立包是[流控 SDK](../sdk/media-flow/README.md)和[Linux SIM 网关](../sdk/sim/README.md)。[管理接口](../server/simControl.ts)已从设备连接分离，[PCM 转换](../server/pcm.ts)不再加载 HTTP 网关。[依赖检查](../scripts/architecture.ts)限制音频基础模块和轮次编排的直接运行时依赖。当前的轮次编排仍依赖工作区数据类型和业务预取规则。要独立发布 SDK，需先稳定事件兼容、取消语义和存储契约。

## 性能复测

### 推拉流与打断

用[同一套脚本](../scripts/bench-media-flow.ts)加载历史版 `4f8a8ca` 和复测版 `38c0e56`，每个工况交替运行三对，以下为中位数。两端使用本地服务和固定输入。首包从模拟 TTS 收到请求计到测试端收到首个二进制帧。停止时间从测试端发送已判定的打断输入计到收到云端停止命令。两者都没有测到声卡或蜂窝对端。复测与自动化回归在同一台机器上运行，CPU 竞争会影响时延。样本少，不能据此推断线上 P95。

| 工况 | 未消费峰值，字节 | 首包，毫秒 | 停止命令，毫秒 | 打断后到达的旧数据，字节 |
| --- | ---: | ---: | ---: | ---: |
| 2 MiB 突发，512 KiB/s 下行，16 KiB/s 消费，第 320 ms 打断 | 2,093,056 → 8,192 | 54.165 → 7.736 | 3,980.955 → 16.219 | 1,949,864 → 0 |
| 同上，第 1,450 ms 打断 | 2,074,624 → 8,192 | 54.503 → 15.401 | 2,783.537 → 3.886 | 1,389,736 → 0 |
| 32 KiB 突发，64 KiB/s 下行，16 KiB/s 消费 | 32,768 → 8,192 | 312.729 → 62.436 | 187.413 → 5.845 | 16,384 → 0 |
| 匀速分块，64 KiB/s 下行，16 KiB/s 消费 | 6,144 → 6,144 | 60.568 → 54.416 | 15.190 → 10.262 | 1,024 → 1,024 |
| 32 KiB 直接回环，无模拟消费 | 32,768 → 8,192 | 6.173 → 2.606 | 2.677 → 5.918 | 0 → 0 |

**百倍目标的范围**　第一行峰值积压下降到旧值的 1/255.5，停止命令的等待中位数缩短到旧值的 1/245.5。前 320 ms 内主要靠 8 KiB 硬窗口控制。延长到 1,450 ms 后三轮均从 8 KiB 调至 4 KiB，再调至 2 KiB。短突发积压仅相差四倍，匀速源无变化。无模拟消费的直接回环中，取消在途读取还可能增加数毫秒。当前证据不能证明端到端速度或并发容量提升百倍。[八组原始读数](benchmarks/review-media.json)与[测量方法](media-benchmark.md)可用于独立复核。

### 模块成本和观测可靠性

| 路径 | 对照结果 | 适用范围 |
| --- | --- | --- |
| PCM16 升采样并转 Base64 | 20 秒输入 P50 从 9.211 降到 4.421 ms，P95 从 27.029 降到 9.518 ms。转换临时缓冲从 960,000 降到 4,800 字节 | [复现实验](../scripts/bench-turn-media.ts)与[原始数据](benchmarks/turn-media.json)。1 秒与 20 秒输入按旧实现逐字节比对，预热七次后交替运行 41 对。临时缓冲不包含输入、输出字符串或进程常驻内存 |
| 实时模型回复进入设备播放管道 | WAV 经 FFmpeg 解码 81.615 ms，原始 PCM 直通 9.316 ms，约 8.76 倍 | [十对读数](../sdk/sim/bench_playback.json)。同一秒静音，替身播放器首次从管道读取的中位时间。实际硬件可能还需重采样 |
| 性能面板点击同期轮次 | 15.521 → 0.458 ms，约 33.9 倍 | 同一 Node 脚本，1,000 个会话共 5 万轮、3,000 个事件，只有 3 个结果。仅测索引和过滤。命中范围变宽时收益会变小 |
| 长参数大结果 | 100 次任务正文点查降到 0 次 | 100 条长输入，每条结果 128 KiB。未修改任务时的全量保存。冷启动读取和实际使用结果仍有成本 |
| OTLP 队列突发 | 200 个根跨度由收到 0 个变为 200 个。2,000 个阶段收到 930 个，计数丢弃 1,070 个 | 全采样，接收器返回 HTTP 200。给根记录动态预留空间，阶段聚合仍保留本机全部观察。更大压力仍会丢根。平台管理员可分别查看队列丢弃与出口失败 |

不同测试段不能相乘。网络对照使用旧版 `4f8a8ca`，转换与面板对照使用 `93b3f77` 的算法。设备管道比较的是同一版的两个协商分支。语音性能面板和采样配置见[操作手册](streaming-performance.md)。

## 回归与复验

本轮 Node 共 942 项，通过 931 项、跳过 11 项、失败 0 项。跳过项依赖 Rust 语音、Whisper 或 Ollama 等本机条件。选定 53 项 Chromium 工作流和 16 项 Linux 网关测试全部通过。生产构建、类型检查、4 项架构检查用例通过。构建仍有大于 700 kB 的压缩包告警。浏览器测试覆盖轮次、策略、性能、会话恢复和语音交互。使用回环模型、伪串口和隔离数据，没有拨打真实电话，没有调用付费语音模型。

```sh
npm ci
npm run verify:architecture
npm run build
npx tsx --test --test-concurrency=4 tests/*.test.ts
PW_CHANNEL=chromium npm run e2e -- tests/session-brief.spec.ts tests/sim-ui.spec.ts tests/performance.spec.ts tests/session-continuity.spec.ts tests/turn*.spec.ts tests/session-apm.spec.ts tests/voice-{backchannel,recovery,replay,order,overlap,logout,ui}.spec.ts
node --import tsx scripts/bench-turn-media.ts
python3 -B tests/sim_gateway.py -v
```

浏览器命令使用 Bash 和已安装的 Chromium。网关依赖与独立安装参考 [SDK 手册](../sdk/sim/README.md)。如需复测历史版，按[弱网复现步骤](media-benchmark.md#复现)在含 Git 历史的目录运行。上线前还要在已获授权的真实线路检查双讲、弱网切换、声卡首声和尾音、每家模型的转写与音频格式、计费以及断线恢复。
