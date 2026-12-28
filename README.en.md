<p align="center">
  <a href="README.md">简体中文</a>　·　<b>English</b>　·　<a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="docs/brand/banner.png" width="100%" alt="ServiceCat · 客服喵">
</p>

<h1 align="center">ServiceCat · Customer support for voice and chat</h1>

<p align="center">
  An AI agent can look up an order, share a status card, and ask a human to approve a cancellation.<br>
  Support teams can review any turn, spot a misclassified intent, and test a policy change with the customer’s exact words.
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> · <a href="#system-design">System design</a> · <a href="#human-approval">Human approval</a> · <a href="#from-calls-to-regression-tests">From calls to regression tests</a> · <a href="#workspace">Workspace</a> · <a href="#metrics-and-comparisons">Metrics and comparisons</a> · <a href="#training-labels">Training labels</a> · <a href="#benchmarks">Benchmarks</a> · <a href="#verification">Verification</a>
  <br><sub><a href="docs/metrics.md">11 layers · 43 metrics</a>　·　<a href="docs/training.md">8 label types · 10 JSONL formats</a>　·　<a href="docs/guide.md">Full guide (中文)</a></sub>
</p>

![A spoken order lookup with live captions and an order status card](docs/showcase/voice.gif)

<p align="center"><sub>Recorded in Chrome · Synthesized Mandarin through a virtual microphone · Local Whisper transcription · Sample order · Silent GIF</sub></p>

## Quick start

For this round's Harness / Ontology / UI acceptance record, see [Thirteen optimization and verification rounds](docs/harness-iterations.md) (Chinese), including code changes, independent review, test commands, and known limits. Shared objects, action permissions, audit lineage, ERP accountability, and model-sovereignty boundaries are defined in the [decision-loop contract](docs/harness-ontology.md) (Chinese).

### τ²-bench Standard customer-service model matrix

All **7 distinct models / 8 submissions** on the current official Standard core leaderboard have configurable mappings. OpenAI, Anthropic, Qwen (vLLM / DashScope compatible), GLM (Zhipu compatible), and Gemini (native Vertex `generateContent` / SSE) accept editable model IDs and Base URLs; GPT-5.2 can also be configured independently as the evaluation user simulator. Local loopback contracts pass across the seven models and five transport families. No real cloud credential has been connected and no official leaderboard run has been performed. Vertex requires a user-supplied project/location Base URL and an already-issued OAuth access token; ServiceCat does not exchange or refresh credentials. Official Pass^1–4 values are references, not ServiceCat results. Race reports now persist in `race.sqlite` with schema versions and SHA-256 integrity checks, supporting restart recovery, non-overwriting replay, and original–regression–rerun links.

![τ²-bench Standard customer-service model matrix](docs/screenshots/harness-round10/tau2-standard-matrix.png)

[Leaderboard provenance and exclusions](docs/tau2-audit/leaderboard.md) · [Real dialogue, approval, receipts, and failure regression](docs/tau2-audit/audit.md) · [Same-task races and sealed replay](docs/race-closure.md) (documents in Chinese)

The text demo requires **Node.js 22.16 or later** and npm. On macOS or Linux, the commands below skip Ollama discovery on first launch and use built-in rules and sample orders. No API key is needed.

```sh
git clone https://github.com/g5n-dev/ServiceCat.git
cd ServiceCat
npm ci
SERVICECAT_DETECT=0 npm run dev
```

Only one service can write to a data directory. Stop the old version before upgrading. Leave `studio-writer.sqlite` in place while the service runs. The lock is released when the process exits.

Open two tabs to try a request that needs human approval. The demo uses the Chinese interface. Copy the two messages exactly as shown.

| Where | What to do | What to expect |
| --- | --- | --- |
| [Customer portal](http://127.0.0.1:4318/chat) | Select **以访客身份咨询** (Continue as a guest). Send `查询订单 SC20260519 的物流` to track the shipment. | A card shows shipping progress and the estimated delivery time. |
| Same conversation | Send `取消订单 SC20260518` to cancel a **different** order that has yet to ship. | The customer sees a pending approval notice. The order is still marked as unshipped. |
| [Staff workspace](http://127.0.0.1:4318/studio#executions?tab=approval) | Sign in as `admin` with the password generated at first launch in `.data/admin-password`. Under **业务操作 → 待审批** (Business actions → Pending approval), check the order number, select **批准执行** (Approve), then **确认批准执行** (Confirm approval). | The sample order changes to canceled. The customer receives one confirmation. |

<details>
<summary><b>Enable local voice processing and connect a chat model</b></summary>

On an Apple Silicon Mac, install Rust, CMake, Clang, FFmpeg, and the macOS Mandarin voice Tingting. Stop the development server and run `npm run local`. The first run downloads and verifies the Whisper base model weights (about 148 MB).

ServiceCat tries to configure voice automatically in a new workspace. If you already ran the text demo, set up speech recognition and synthesis under **模型接入** (Models), or run `npm run voice:configure` in a second terminal. Open **语音交互** (Voice) and select **测试语音链路** (Test voice) before turning on your microphone.

Administrators can connect Ollama, an OpenAI-compatible endpoint, or Anthropic. Test the connection and save the model settings in the workspace. Check what data the provider receives and how much it charges before using an external service. [Model and voice setup](docs/models.md)

</details>

## System design

**A turn connects three records.** The original message captures what the customer asked for. A task graph explains which actions can proceed. A review records what should change without overwriting the reply.

![Client interfaces, tenant runtime and business actions, with voice, storage, knowledge and model services](docs/design/runtime-en.svg)

| Decision | How it works |
| --- | --- |
| Separate views by role | Customers see their own chat. Agents manage the queue. Operations staff review intents and tasks. Administrators manage access, usage and approvals. [Dashboards](docs/dashboard.md) |
| Combine acoustic and semantic signals | Rust detects speech and segments audio. The workspace distinguishes a brief acknowledgment from a stop request or a new question before interrupting playback. [Voice policy](docs/agent-evolution.md) |
| Simulate inbound and outbound calls | The caller speaks first on inbound calls. On outbound calls, the agent explains the purpose and asks whether the customer can talk. Set separate noise thresholds, interruption modes and phrases for inbound calls, outbound openings and confirmed calls. [Setup guide in Chinese](docs/guide.md#呼入呼出和自适应打断) |
| Check dependencies before acting | Preview the effect of approval. If a client already acted, review its receipt. Reading or labeling the conversation never replays the action. [Human review](docs/human-review.md) |
| Compare changes on the same inputs | Replay both policies offline, then check release gates, reviews and version history. Measure live effects separately. [Release workflow](docs/strategy-workflow.md) |

[Detailed design (Chinese)](docs/design.md) · [Navigation](docs/navigation.md) · [Integrations](docs/connectors.md) · [Models and voice](docs/models.md)

## Human approval

When a customer asks to cancel an order, an administrator can check the original message, the order, and the steps that depend on it. **Selecting a branch previews the consequences. Only confirmation submits the decision.** If the client has already canceled the order, it can report a receipt for an administrator to review. The review determines whether subsequent steps can proceed. The server never repeats that cancellation.

![A guest tracks a shipment and requests a cancellation. An administrator previews the branches and approves the request. The guest receives confirmation.](docs/showcase/approval.gif)

[Full branch diagram](docs/showcase/branches.png) · [Customer confirmation](docs/showcase/result.png) · [Approval and sandbox exploration](docs/human-review.md) · [Client action receipts](sdk/action-receipts.md)

## From calls to regression tests

A customer asks whether their headphones are still under warranty. The agent misses the knowledge query. Select **Create regression cases** from a turn review or a layered evaluation to start with that message.

1. Filter source issues, redact the text, and check the agent and expected intents. Review up to 30 cases at a time. Supply missing targets yourself.
2. Select **Run in sandbox** to inspect routing and simulated steps. Open the relevant rule from a failure and return to the draft. Saved rules take effect immediately. Run the sandbox again after returning.
3. Add the reviewed cases, then choose **View these cases → Run these cases**. This checks saved routes without external business calls. Saving a version still runs the full regression suite.

[![One of six synthetic calls misses the expected warranty intent](docs/screenshots/regression-review.png)](docs/voice-agent-review.md)

When earlier turns matter, open **Branch replay** in the turn details. Rewrite the message and add follow-ups. The original resumes an existing cancellation approval. The rewrite looks up a different order. Both use sample orders and mock replies, leaving live tasks untouched.

[![A pending cancellation and a lookup for another order](docs/screenshots/branch-replay.png)](docs/voice-remote-review.md#分支回放)

[Import a read-only PostgreSQL or MySQL view](docs/database-import.md) in dry-run mode by default. Add `--apply` to write samples. Both engines can also store [personal dashboards](docs/dashboard.md). Conversations and tasks remain in SQLite.

## Workspace

| **Knowledge graph** · Trace an entity to its sources | **Conversation comparison** · Align 2–4 chats by turn or exact wording |
| --- | --- |
| [![Knowledge graph](docs/screenshots/knowledge-map.png)](docs/knowledge.md) | [![Side-by-side conversations](docs/screenshots/session-compare.png)](docs/quality.md#多会话对比) |
| **Layered evaluation** · Calculate metrics from available evidence | **Policy comparison** · Test changes on the same samples |
| [![Layered evaluation](docs/screenshots/evidence.png)](docs/evidence.md) | [![Policy comparison](docs/screenshots/policy-comparison.png)](docs/strategy-workflow.md) |
| **Tool setup** · Grant access, bind an intent and try it in a sandbox | **Personal dashboard** · Preview metrics and the time range |
| [![Tool setup](docs/screenshots/connector-rehearsal.png)](docs/connectors.md) | [![Personal dashboard](docs/screenshots/dashboard-preview.png)](docs/dashboard.md) |

- **Customer support and human handoff** · Voice and chat share intent rules. Configure parent and child intents, priorities, and what to say while the customer waits. Combine acoustic and semantic cues to decide when to interrupt playback. [Interruption policies](docs/agent-evolution.md) · [Card designer](docs/screenshots/cards.png)
- **Review and labeling** · Conversation traces connect speech recognition, intent detection, model calls, and tool use. Save a problematic turn as a Badcase, assign it to independent reviewers, and send disagreements to a human adjudicator. [Turn review](docs/quality.md) · [Labeling statistics](docs/quality.md#标注统计)
- **Evaluation and releases** · Import recordings, CSV, JSON, or logs. Audio alone reveals pauses and overlapping speech. Transcripts and call logs help pinpoint errors. Runtime policies support offline A/B replay, configurable release gates, approval, rollout, and post-release checks. [Evaluation SDK](sdk/README.md) · [Versions and rollback](docs/strategy-workflow.md)
- **Teams and integrations** · Each tenant manages its own accounts, models, conversations, and knowledge. Track token usage by feature, tenant, and model, with separate figures for reported and estimated usage. The interface supports Simplified Chinese and English. [Role-based dashboards](docs/dashboard.md) · [SCIM 2.0 user sync](docs/employee-directory.md) · [HTTP, MCP, and A2A](docs/connectors.md)

## Metrics and comparisons

The evaluator supports **43 built-in metrics across 11 layers**. Audio reveals silence. A separate channel for each speaker also reveals overlap. Add reference transcripts, intent labels, interruption decisions and call logs to investigate where problems started.

| Question | Check first | Inspect |
| --- | --- | --- |
| Why did the customer wait? | End-of-speech to playback P95, ASR time, first token and tool latency | [Conversation APM](docs/screenshots/session-apm.png) · [System APM](docs/screenshots/system-apm.png) |
| Did we mishear the request or miss a step? | Character error rate, first-intent accuracy, full sequence match and intent completion | [Layers](docs/metrics.md#分层评测) · [Compare sessions](docs/quality.md#多会话对比) |
| Did faster interruptions introduce mistakes? | False alarms, missed interruptions, latency and a separate denominator for each | [Six interruption metrics](docs/metrics.md#六个打断指标) |
| Which tenant, feature or model drove usage? | Calls, input and output tokens, reported vs. estimated counts and budget utilization | [Accounting](docs/metrics.md#token-与预算) · [Tenant usage](docs/screenshots/tenant-usage.png) |
| How reliable are reviews? | Completion, agreement, agreement with independent adjudicators and active time | [Definitions](docs/metrics.md#标注与轨迹) · [Reviewer stats](docs/screenshots/annotation-stats.png) |
| Is a policy ready to ship? | Valid pairs, passes, regressions, blocked actions and unresolved cases | [Experiments and thresholds](docs/metrics.md#策略实验与门槛) · [Release](docs/screenshots/release-process.png) |

### Compare three samples locally

After `npm ci`, run this from the repository root. It uses the application's parser and evaluator on two synthetic batches, [A](docs/examples/eval-a.csv) and [B](docs/examples/eval-b.csv). No server or model access is required.

```sh
node --import tsx docs/examples/compare.mjs
```

| Metric | Baseline A | Candidate B | Valid pairs |
| --- | ---: | ---: | ---: |
| Actual interruption rate | 66.7% | 66.7% | 3 |
| Interruption decision accuracy | 33.3% | 100% | 3 |
| First-intent accuracy | 100% | 100% | 3 |
| Full intent sequence match | 66.7% | 100% | 3 |
| End of speech to playback P95 | 680 ms | 500 ms | 2 |

**Both policies interrupted twice.** A missed one request and interrupted an acknowledgment. B lacks one playback timestamp, leaving only two pairs for latency. A gate requiring three pairs would still report insufficient evidence.

[Formulas and examples (Chinese)](docs/metrics.md) · [Import your data](docs/evidence.md) · [Comparison script](docs/examples/compare.mjs)

## Training labels

As an administrator or operations user, open [Training labels](http://127.0.0.1:4318/studio#quality?tab=training). Select a range of turns, identify the first mistake, flag key turns and propose a better response. Score the overall outcome separately. Unreviewed turns remain ungraded.

<p align="center">
  <a href="docs/training.md"><img src="docs/showcase/trajectory.gif" width="610" alt="A reviewer identifies a context error on turn two of a delivery address change and saves a correction and partial resolution"></a><br>
  <sub>Recorded in Chrome with a synthetic three-turn conversation. Cropped and retimed for readability.</sub>
</p>

| Label | Data exported | Use |
| --- | --- | --- |
| Reference, pointwise, multi-dimensional | Target reply, score from 0–100 or ratings from 1–5 per dimension | SFT, absolute quality and reward design |
| Pairwise, listwise | Chosen and rejected answers or a ranking. Four ranked replies yield six pairs. Ties are skipped for RM and DPO. | Reward modeling, DPO |
| Trajectory | Original messages, turn reviews, key turns, corrections, outcome and score | Multi-turn agent evaluation |
| Single or group rewards | Policy, rollout ID, responses, raw rewards and normalized group rewards | PPO-RLHF and GRPO data preparation |

Administrators can preview and download JSONL. The workspace handles sampling, review and export. An external trainer updates model weights. [Labeling guide (Chinese)](docs/training.md) · [Example JSONL](docs/examples/trajectory.jsonl) · [Review details](docs/screenshots/trajectory-summary.png)

## Benchmarks

2026-12-16 · Apple M2 Pro · 10 cores · 32 GiB RAM · macOS 26.3 · Node.js 25.8.0

Each metric is the median of three independent runs per scenario. The HTTP client and server ran in separate processes with 400 conversations per run, local SQLite storage, built-in rules, and simulated orders. The table measures message submissions only. It excludes model inference and voice processing.

![Order lookup throughput and P95 latency for 1 to 64 clients](docs/design/order-load.svg)

<sub>Recomputed from the original public benchmark records.</sub>

| Scenario | Concurrency | Requests/s | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Order lookup | 1 | 1,236 | 0.74 ms | 1.20 ms | 1.80 ms |
| Order lookup | 16 | 1,555 | 8.94 ms | 18.16 ms | 20.00 ms |
| Order lookup | 64 | 1,591 | 38.02 ms | 41.66 ms | 77.83 ms |
| Order lookup, conditional cancellation, and business hours in one turn | 16 | 729 | 19.10 ms | 39.83 ms | 41.83 ms |

Raising concurrency from 16 to 64 increased order lookup throughput by about 2% while P95 latency rose to 2.3 times its previous value. For capacity planning, repeat the tests with your own models, business APIs, and network conditions.

| Additional measurements | Sample | Result |
| --- | --- | --- |
| Chrome, from clicking Send to seeing the order result | 4 guest–agent pairs, 100 lookups per run | P95 **48.8 ms** |
| Time for a message to appear on the recipient’s screen | 100 messages in each direction per run | Guest to agent P95 **57.7 ms**, agent to guest P95 **55.3 ms** |
| Rust + Whisper base on Metal | 3 short synthesized Mandarin phrases, one request at a time. All 45 transcripts matched the expected text. | Median server processing time **96 ms**, excluding capture, segmentation, and reply generation |

[Rust voice benchmarks](docs/voice-remote-review.md) · The local service defaults to two Whisper decoders sharing model weights. With four concurrent requests, batches finished sooner but median request latency rose. Set `SERVICECAT_ASR_WORKERS=1` for a single decoder.

[Methodology and reproduction steps](docs/benchmarks/README.md) · [Raw results for all 18 runs](docs/benchmarks/local.json) · [Earlier long-conversation tests](docs/performance-2026-12-15.md)

## Architecture and verification

| Component | Responsibilities |
| --- | --- |
| [React workspace](web/) | Customer portal, agent inbox, configuration, evaluations, and trace diagrams |
| [TypeScript server](server/) | Identity and tenants, semantic interruption decisions, intent routing, knowledge retrieval, model calls, approvals, SQLite storage, and server-sent events |
| [Rust voice service](voice/) | PCM resampling, voice activity detection, segmentation, Whisper transcription, system speech synthesis, and recording analysis |
| [Integration tools](sdk/) | Evaluation data collection, directory sync, action receipts, and the operations assistant |

### Verification

2026-12-28 · Final Node run: 1,747 tests (1,733 passed, 14 skipped, 0 failed). Full Chrome run: 714 tests (707 passed, 7 skipped, 0 failed), 41.2 minutes with no retries. The same final build passed all 7 media captures, both GIF conversions, and the documentation/media integrity gate. A clean export also passed `npm ci`, the build, and **92/92** τ²/race/Vertex tests. Skipped tests require their respective external integrations; this does not verify real cloud models or telephone lines.

[Voice agent design review and current results](docs/voice-agent-review.md) · [Browser scenarios](docs/interaction-coverage.md) · [Database checks](docs/database-import.md#可选的本机集成验收)

`npm run verify:interactions` builds the app and checks requests from Chrome traces. After building, run `npm run screenshots -- --workflows` to capture the four workflow screenshots in a disposable tenant.

#### Historical baseline

Built from a clean archive of [`7d25ecb`](https://github.com/g5n-dev/ServiceCat/commit/7d25ecbc1e7258d657b2385cfd257becaede1e39) with the locked dependencies. [Environment, commands, build warnings and results](docs/benchmarks/verification.json)

| Check | Measured result | Scope |
| --- | --- | --- |
| Build and architecture | Passed, 310 modules, 0 violations, 0 cycles | TypeScript, Vite and module boundaries |
| Default Node tests | 831 passed, 0 failed, 11 skipped | 9 require the Rust voice service, 2 require Ollama |
| Training workflows in Chrome | 7 / 7 passed | Turn review, drafts, record deletion during edits, narrow screens, preferences and export. Sampling used a local HTTP fixture. |
| Chrome workspace and approvals | 27 / 27 UI tests and 9 / 9 action tests passed | Menu permissions, graphs, selectors, dates, session comparison, approval branches and duplicate receipts |
| Training code coverage | Lines 100%, branches 98.48%, functions 100% | Only [domain logic](training.ts), [API](server/training.ts) and [sampling](server/trainingSampling.ts) |

```sh
npm run verify:architecture
npm run build
npm test
npm run e2e -- tests/approval-dag.spec.ts tests/ui-operations-chain.spec.ts
npm run e2e -- tests/graph-style.spec.ts tests/select-fields.spec.ts tests/date-fields.spec.ts tests/session-compare.spec.ts tests/workspace-menu.spec.ts
npm run e2e -- tests/training.spec.ts tests/training-links.spec.ts
node docs/benchmarks/summarize.mjs
node docs/design/diagrams.mjs --check
```

Browser tests use Chrome by default. Voice and local model integration tests require the corresponding services. [Verification notes](docs/verification.md) · [Acceptance checklist](docs/acceptance.md) · [Workspace navigation](docs/navigation.md)

> ServiceCat listens on localhost by default. Order, shipping, and phone scenarios use sample data or simulations. Before connecting live systems, verify tool permissions, approval conditions, and failure handling in the sandbox. Keep `.data/`, model credentials, and real customer data out of version control.
