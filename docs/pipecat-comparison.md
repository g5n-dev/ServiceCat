# Pipecat 与 ServiceCat 的语音控制边界

对照基线为 [ServiceCat da74ea9](https://github.com/g5n-dev/ServiceCat/tree/da74ea9331c49aa187b13937f4a9f24964d5ffac) 和 [Pipecat v1.19.0](https://github.com/pipecat-ai/pipecat/tree/a354ccace26507d6b9d7f6602e6c38562ae79703)。部署时的引擎选项和授权规则见[通话时序](voice-pipeline.md)。

## 哪些是框架提供的能力

- [Pipecat 管线模板](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/cli/templates/server/_macros/pipeline_components.jinja2#L55-L81)分别构建级联和实时语音管线。级联显式组合 STT、对话和 TTS。实时语音模型可自行收发音频。共用传输与上下文处理不要求把同一段音频同时送入两套生成服务。
- [LiveKit AgentSession](https://github.com/livekit/agents/blob/a1e3c415fa81fb5f2dee61e68ea5eca2fa58fe61/livekit-agents/livekit/agents/voice/agent_session.py#L480-L499)分别配置语音识别、模型、语音合成与话轮处理。[话轮检测优先级](https://github.com/livekit/agents/blob/a1e3c415fa81fb5f2dee61e68ea5eca2fa58fe61/livekit-agents/livekit/agents/voice/agent_activity.py#L590-L664)还处理服务端判轮和本地检测冲突。实时模型可搭配额外转写，额外转写本身不代表启动第二条回复管线。
- [OpenAI Agents 实时语音指南](https://github.com/openai/openai-agents-python/blob/fa042d96fbb2aac9211b34fe4e1d1c3f4d92ad2f/docs/realtime/guide.md#L174-L195)说明如何由应用提交音频与控制回复生成。应用可以在回复前执行自己的判断，仍需按服务商协议处理确认、转写和音频的时序。

ServiceCat 采用按终端配置主路、按话轮决定是否交接的策略。默认的语义打断使用本地规则与 Rust 控制，不会自动启动一个远程判别模型。级联可选的实时问候候选、只读引导的确认窗口和只记录差异的转写复核均为本项目的策略，不能据此推断其他框架的默认行为。保留问候候选是为了兼容已授权部署，尚无证据表明其时延收益覆盖额外请求成本。

## 可以共用什么

级联可以在临时文本上做只读预取。受控端到端还能在提交音频、确认引导后提前生成。两者能共用候选的撤销、播放权和业务提交约束。端到端额外需要处理服务商确认、最终转写和音频三者乱序。直通模式允许音频先行，不能把受控模式的终稿门槛强加给它。

| 控制点 | Pipecat 源码 | ServiceCat 基线与取舍 |
| --- | --- | --- |
| 控制帧优先级 | [输入队列](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/processors/frame_processor.py#L140-L187)依次处理启动、系统、常规帧，同级保持顺序。[后台任务](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/processors/frame_processor.py#L1361-L1406)分离系统与普通工作。 | [Rust 话段状态机](https://github.com/g5n-dev/ServiceCat/blob/da74ea9331c49aa187b13937f4a9f24964d5ffac/voice/src/pipeline.rs)处理阶段推进。跨话段的抢占还依赖宿主调度，单次状态迁移耗时无法代表队列延迟。 |
| 打断 | [处理器取消](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/processors/frame_processor.py#L1161-L1183)区分可打断任务，[输出端](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/transports/base_output.py#L793-L824)另行清理积压音频。 | [旧话段串行链](https://github.com/g5n-dev/ServiceCat/blob/da74ea9331c49aa187b13937f4a9f24964d5ffac/server/simMedia.ts#L270-L324)存在取消后仍等待旧回调的风险。应立即撤销旧播放权，让新话段独立推进，并验证迟到结果无法改写新话段。设备已缓存的声音仍须设备端停止。 |
| 预生成 | [SpeculationGate](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/turns/speculation_gate.py#L144-L213)缓存候选，允许确认先到，取消时丢弃。[LLM 工具分支](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/services/llm_service.py#L2207-L2220)单独处理推测中的工具调用。 | [受控门](../server/realtimeGate.ts)复核文本、引导、有效性与确认，750 ms 只限制引导确认。业务权限、预取和播放各自复核，避免把生成许可当作工具授权。 |
| 并行与流控 | [并行管线](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/pipeline/parallel_pipeline.py#L149-L209)同步生命周期并按帧 ID 去重。[输出队列](https://github.com/pipecat-ai/pipecat/blob/a354ccace26507d6b9d7f6602e6c38562ae79703/src/pipecat/transports/base_output.py#L911-L937)之外还需考虑具体传输实现。 | [并行仲裁](../server/simArbitration.ts)按业务一致性决定交付。[播放流控](../sdk/media-flow/index.ts)按终端已消费字节调节窗口。模型上传积压、候选暂存和设备播放积压应分开计量。 |

## 本次收敛

[通话级 Rust 控制](../voice/src/pipeline.rs)用同一组枚举回答两个问题。当前证据应继续、暂挂、恢复还是打断？新话段应启动、排队还是拒绝？[宿主调度器](../server/voiceScheduler.ts)按通话执行这些决定。立即打断先摘除旧工作再发送取消，旧回调迟到时只归还资源名额。普通话段维持 FIFO。执行中、排队和取消后仍未退场的工作合计最多三个，避免不可取消的外部请求无限堆积。语义模式需要等有效证据，不能把每次起声都当成明确抢话。

[打断回归](../tests/sim-preemption.test.ts)验证旧回复未返回时新话段能在说完前上传。对照同一项目改造前后的时序可用[回环基准](../scripts/bench-voice-preemption.ts)。这种按通话控制的方案便于限制并发和统一两种引擎的授权。Pipecat 的通用处理器仍有更灵活的逐帧扩展点和不可中断帧语义。需要保证不可撤销动作完整执行时，还要由业务层单独处理授权、幂等和提交状态。

## 离线重放

在项目根目录运行。Python 依赖仅供此次比较，安装后重放无需外网或密钥。

```bash
npm ci
envdir=$(mktemp -d)
uv venv --python 3.12 "$envdir/venv"
uv pip install --python "$envdir/venv/bin/python" pipecat-ai==1.19.0
"$envdir/venv/bin/python" scripts/bench-pipecat-gate.py
```

[Python 驱动](../scripts/bench-pipecat-gate.py)校验版本和上游门控源码 SHA-256，使用真实帧及同步门控。[Node 驱动](../scripts/bench-pipecat-gate.ts)调用 Rust 编译的 Wasm 话段处理器与 TypeScript 受控门，用固定只读引导和本地回调模拟协议事件。每轮新建一个门，以一个候选标记验证能否交付。Pipecat 在撤销和打断后补发结束事件，ServiceCat 在打断后补发迟到的确认。脚本在错误放行、重复生成或漏放时失败。

下表为 ServiceCat da74ea9 和 Pipecat v1.19.0 在 x86_64、Node 24.22.3、CPython 3.12.14 上的一次测量。四种场景轮换起始顺序，各预热 4 批再测 12 批，每批 1,000 轮。耗时为各批每轮平均值的中位数，单位 µs。输出 JSON 附每批原值。

| 到达顺序 | 双方每批放行数 | ServiceCat | Pipecat |
| --- | ---: | ---: | ---: |
| 先确认再有候选 | 1,000 | 7.83 | 4.69 |
| 先有候选再确认 | 1,000 | 8.90 | 6.07 |
| 改口撤销 | 0 | 12.79 | 7.84 |
| 中途打断 | 0 | 17.97 | 7.92 |

两侧对放行的判断一致。ServiceCat 还执行文本归一化、计时器、确认匹配和取消信号处理。Pipecat 使用已分类的帧，计时含帧构造。该结果只能定位各自的本地开销。它不覆盖异步调度、模型推理、PCM、网络或设备播出，无法据此计算两个引擎的相对速度。评价用户可感知的收益时，应在同设备、同音频和相同网络条件下测首个可播放样本时间、打断到设备静音的延迟、积压时长和迟到误播次数。
