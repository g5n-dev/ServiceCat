/**
 * Capability gap matrix between the upstream τ²-bench and this adapter.
 *
 * Status values:
 * - `covered`: implemented in the adapter with deterministic evidence.
 * - `partial`: protocol seam exists, but the real upstream implementation or
 *   live dependency is not wired.
 * - `missing`: not implemented.
 *
 * Upstream references point to files in the recorded upstream commit.
 */

export type CoverageStatus = 'covered' | 'partial' | 'missing'

export interface GapItem {
  id: string
  scope: string
  upstream: string
  upstreamReference: string
  status: CoverageStatus
  adapterArtifact: string
  note: string
}

export const GAP_MATRIX: GapItem[] = [
  {
    id: 'task-init',
    scope: '官方任务/环境初始化',
    upstream: 'Task / UserScenario / EvaluationCriteria / InitialState Pydantic models',
    upstreamReference: 'src/tau2/data_model/tasks.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/protocol.ts, server/tau2/schema.ts',
    note: 'Task schema, defaults (reward_basis=[DB, COMMUNICATE]), and init data/actions/history are validated and normalized.',
  },
  {
    id: 'env-init',
    scope: '官方任务/环境初始化',
    upstream: 'Environment constructor applies initialization data, actions, and message history',
    upstreamReference: 'src/tau2/environment/environment.py',
    status: 'partial',
    adapterArtifact: 'server/tau2/env.ts, server/tau2/registry.ts',
    note: 'Init replay exists for the bundled mock environment. Airline/retail/telecom/banking/intake task sets are vendored and schema-validated, but their Python DB/policy/tools environments are unresolved.',
  },
  {
    id: 'policy-tool-protocol',
    scope: '策略与工具协议映射',
    upstream: 'Policy text, Tool signatures, ToolType READ/WRITE classification',
    upstreamReference: 'src/tau2/environment/toolkit.py, src/tau2/environment/tool.py',
    status: 'partial',
    adapterArtifact: 'server/tau2/env.ts, server/tau2/bridge.ts',
    note: 'Tool signatures and READ/WRITE/VERIFY/TRANSFER capability mapping exist for mock tools; full domain tool catalogs are not bundled.',
  },
  {
    id: 'user-simulation',
    scope: '用户模拟与共享状态',
    upstream: 'HalfDuplexUser simulator with persona/instructions and user tool calls',
    upstreamReference: 'src/tau2/user/user_simulator_base.py, src/tau2/user/user_simulator.py',
    status: 'partial',
    adapterArtifact: 'server/tau2/user.ts',
    note: 'Deterministic scripted user only. The LLM user simulator that reads the task persona/instructions and issues user tools is not wired.',
  },
  {
    id: 'servicecat-conversation',
    scope: 'ServiceCat 对话和动作执行',
    upstream: 'Half-duplex agent turn loop with tool execution and tool result messages',
    upstreamReference: 'src/tau2/orchestrator/orchestrator.py, src/tau2/agent/base/participant.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/servicecat.ts, server/tau2/scenario.ts, server/tau2/integration.ts',
    note: 'Boots the real createApp in an isolated temp dataDir over loopback HTTP: a real session and user message are created, real intents/tasks/decisions are read back from the live State, and write tasks pass the real approval -> complete receipt contract. The production LLM agent and cloud model remain a boundary; no cloud call is made locally.',
  },
  {
    id: 'eval-db',
    scope: '最终状态与动作校验',
    upstream: 'EnvironmentEvaluator: gold replay, DB hash comparison',
    upstreamReference: 'src/tau2/evaluator/evaluator_env.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/evaluator.ts',
    note: 'Gold environment replays reference actions; predicted env replays the trajectory; agent and user DB hashes are compared. Hash algorithm is adapter-local, not upstream Pydantic hash.',
  },
  {
    id: 'eval-env-assertion',
    scope: '最终状态与动作校验',
    upstream: 'EnvAssertion checks against predicted environment',
    upstreamReference: 'src/tau2/evaluator/evaluator_env.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/evaluator.ts',
    note: 'Assertions run on the predicted environment; failures are recorded per assertion.',
  },
  {
    id: 'eval-action',
    scope: '最终状态与动作校验',
    upstream: 'ActionEvaluator: match reference action to agent tool call (compare_args)',
    upstreamReference: 'src/tau2/evaluator/evaluator_action.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/evaluator.ts',
    note: 'compare_with_tool_call semantics reproduced: name match, compare_args subset equality, empty compare_args = name match.',
  },
  {
    id: 'eval-communicate',
    scope: '最终状态与动作校验',
    upstream: 'CommunicateEvaluator: semantic LLM judge (default) or substring scorer',
    upstreamReference: 'src/tau2/evaluator/evaluator_communicate.py',
    status: 'partial',
    adapterArtifact: 'server/tau2/evaluator.ts',
    note: 'Only the deterministic substring scorer is implemented. The default semantic LLM judge (paraphrase/translation aware) is not wired.',
  },
  {
    id: 'eval-nl',
    scope: '最终状态与动作校验',
    upstream: 'NLAssertionsEvaluator: LLM judges free-form assertions',
    upstreamReference: 'src/tau2/evaluator/evaluator_nl_assertions.py',
    status: 'missing',
    adapterArtifact: 'server/tau2/evaluator.ts',
    note: 'NL assertions are reported as unjudged and excluded from the reward product; no LLM judge is called.',
  },
  {
    id: 'lineage',
    scope: '轨迹/血缘留存',
    upstream: 'SimulationRun persisted with messages, reward, provenance',
    upstreamReference: 'src/tau2/data_model/simulation.py, src/tau2/runner/',
    status: 'covered',
    adapterArtifact: 'server/tau2/lineage.ts',
    note: 'Append-only JSONL with full trajectory, tool calls, reward breakdown, env hashes, upstream commit and adapter version.',
  },
  {
    id: 'attribution',
    scope: '失败归因',
    upstream: 'Reward breakdown per component and termination reason diagnostics',
    upstreamReference: 'src/tau2/evaluator/evaluator.py, src/tau2/data_model/simulation.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/attribution.ts',
    note: 'Maps DB/ENV/ACTION/COMMUNICATE/NL and premature termination to explicit failure causes with check evidence.',
  },
  {
    id: 'regression',
    scope: '失败转 ServiceCat 回归',
    upstream: 'Replayable failed cases fed back into the agent regression suite',
    upstreamReference: 'n/a (ServiceCat-side integration)',
    status: 'covered',
    adapterArtifact: 'server/tau2/servicecat.ts, server/tau2/regression.ts, server/tau2/integration.ts, scripts/tau2/regression-export.ts',
    note: 'Failed routings are anchored to a real live session/message, POSTed to the real /evaluations/collect endpoint, then re-run through /quality/compare; evaluationId, actual route, passed result and source link (session + message) are recorded. The badcase review endpoint and LLM judge are not wired.',
  },
  {
    id: 'passk',
    scope: 'Pass^k 计算与可复跑结果',
    upstream: 'Leaderboard mean-reward averaging; repeated-trial all-pass Pass^k; crossed Pass^3',
    upstreamReference: 'src/tau2/metrics/benchmark.py, src/tau2/runner/pass3.py',
    status: 'covered',
    adapterArtifact: 'server/tau2/metrics.ts',
    note: 'Official-style mean reward (per-task then equal-weighted) and repeated-trial Pass^k implemented as an all-k conjunction: a task passes only when every scored trial reaches reward exactly 1.0, matching the upstream pass3 all-pass semantics. Not the independent-sample pass@k.',
  },
  {
    id: 'passk-crossed',
    scope: 'Pass^k 计算与可复跑结果',
    upstream: 'Crossed voice-condition Pass^3 (reference/customer/service seeds)',
    upstreamReference: 'src/tau2/runner/pass3.py',
    status: 'missing',
    adapterArtifact: 'none',
    note: 'The crossed R/C/S three-condition Pass^3 aggregation is not implemented; only repeated-trial all-k and mean reward are computed.',
  },
  {
    id: 'live-cloud',
    scope: '官方联调边界',
    upstream: 'Live leaderboard submission, private trajectory verification, real model/cloud calls',
    upstreamReference: 'docs/leaderboard-submission.md, src/tau2/scripts/leaderboard/',
    status: 'missing',
    adapterArtifact: 'none',
    note: 'No official cloud benchmark run, no official score, no private trajectory verification performed.',
  },
]

export function summary(): { covered: number; partial: number; missing: number; total: number } {
  const counts = { covered: 0, partial: 0, missing: 0 }
  for (const item of GAP_MATRIX) counts[item.status] += 1
  return { ...counts, total: GAP_MATRIX.length }
}
