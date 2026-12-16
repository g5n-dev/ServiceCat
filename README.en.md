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
  <a href="#quick-start"><b>Quick start</b></a>　·　<a href="#human-approval">Human approval</a>　·　<a href="#workspace">Workspace</a>　·　<a href="#benchmarks">Benchmarks</a>　·　<a href="docs/guide.md">Full guide (中文)</a>
</p>

![A spoken order lookup with live captions and an order status card](docs/showcase/voice.gif)

<p align="center"><sub>Recorded in Chrome · Synthesized Mandarin through a virtual microphone · Local Whisper transcription · Sample order · Silent GIF</sub></p>

## Quick start

The text demo requires **Node.js 22.16 or later** and npm. On macOS or Linux, the commands below skip Ollama discovery on first launch and use built-in rules and sample orders. No API key is needed.

```sh
git clone https://github.com/g5n-dev/ServiceCat.git
cd ServiceCat
npm ci
SERVICECAT_DETECT=0 npm run dev
```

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

## Human approval

When a customer asks to cancel an order, an administrator can check the original message, the order, and the steps that depend on it. **Selecting a branch previews the consequences. Only confirmation submits the decision.** If the client has already canceled the order, it can report a receipt for an administrator to review. The review determines whether subsequent steps can proceed. The server never repeats that cancellation.

![A guest tracks a shipment and requests a cancellation. An administrator previews the branches and approves the request. The guest receives confirmation.](docs/showcase/approval.gif)

[Full branch diagram](docs/showcase/branches.png) · [Customer confirmation](docs/showcase/result.png) · [Approval and sandbox exploration](docs/human-review.md) · [Client action receipts](sdk/action-receipts.md)

## Workspace

| **Knowledge graph** · Trace an entity to its sources | **Conversation comparison** · Align 2–4 chats by turn or exact wording |
| --- | --- |
| [![Knowledge graph](docs/screenshots/knowledge-map.png)](docs/knowledge.md) | [![Side-by-side conversations](docs/screenshots/session-compare.png)](docs/quality.md#多会话对比) |
| **Layered evaluation** · Calculate metrics from available evidence | **Policy comparison** · Test changes on the same samples |
| [![Layered evaluation](docs/screenshots/evidence.png)](docs/evidence.md) | [![Policy comparison](docs/screenshots/policy-comparison.png)](docs/strategy-workflow.md) |

- **Customer support and human handoff** · Voice and chat share intent rules. Configure parent and child intents, priorities, and what to say while the customer waits. Combine acoustic and semantic cues to decide when to interrupt playback. [Interruption policies](docs/agent-evolution.md) · [Card designer](docs/screenshots/cards.png)
- **Review and labeling** · Conversation traces connect speech recognition, intent detection, model calls, and tool use. Save a problematic turn as a Badcase, assign it to independent reviewers, and send disagreements to a human adjudicator. [Turn review](docs/quality.md) · [Labeling statistics](docs/quality.md#标注统计)
- **Training data** · Write reference answers, rank replies, and score multi-turn conversations. Sample model responses, assign rewards, and export JSONL for SFT, reward modeling, DPO, PPO-RLHF, or GRPO. [Labeling guide and examples (Chinese)](docs/training.md)
- **Evaluation and releases** · Import recordings, CSV, JSON, or logs. Audio alone reveals pauses and overlapping speech. Transcripts and call logs help pinpoint errors. Runtime policies support offline A/B replay, configurable release gates, approval, rollout, and post-release checks. [Evaluation SDK](sdk/README.md) · [Versions and rollback](docs/strategy-workflow.md)
- **Teams and integrations** · Each tenant manages its own accounts, models, conversations, and knowledge. Track token usage by feature, tenant, and model, with separate figures for reported and estimated usage. The interface supports Simplified Chinese and English. [Role-based dashboards](docs/dashboard.md) · [SCIM 2.0 user sync](docs/employee-directory.md) · [HTTP, MCP, and A2A](docs/connectors.md)

## Benchmarks

2026-12-16 · Apple M2 Pro · 10 cores · 32 GiB RAM · macOS 26.3 · Node.js 25.8.0

Each metric is the median of three independent runs per scenario. The HTTP client and server ran in separate processes with 400 conversations per run, local SQLite storage, built-in rules, and simulated orders. The table measures message submissions only. It excludes model inference and voice processing.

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

[Methodology and reproduction steps](docs/benchmarks/README.md) · [Raw results for all 18 runs](docs/benchmarks/local.json) · [Earlier long-conversation tests](docs/performance-2026-12-15.md)

## Architecture and verification

| Component | Responsibilities |
| --- | --- |
| [React workspace](web/) | Customer portal, agent inbox, configuration, evaluations, and trace diagrams |
| [TypeScript server](server/) | Identity and tenants, semantic interruption decisions, intent routing, knowledge retrieval, model calls, approvals, SQLite storage, and server-sent events |
| [Rust voice service](voice/) | PCM resampling, voice activity detection, segmentation, Whisper transcription, system speech synthesis, and recording analysis |
| [Integration tools](sdk/) | Evaluation data collection, directory sync, action receipts, and the operations assistant |

```sh
npm run verify:architecture
npm run build
npm test
npm run e2e -- tests/approval-dag.spec.ts tests/ui-operations-chain.spec.ts
```

Browser tests use Chrome by default. Voice and local model integration tests require the corresponding services. [Verification notes](docs/verification.md) · [Acceptance checklist](docs/acceptance.md) · [Workspace navigation](docs/navigation.md)

> ServiceCat listens on localhost by default. Order, shipping, and phone scenarios use sample data or simulations. Before connecting live systems, verify tool permissions, approval conditions, and failure handling in the sandbox. Keep `.data/`, model credentials, and real customer data out of version control.
