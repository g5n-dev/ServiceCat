/**
 * τ²-bench protocol types (re-implemented for the ServiceCat adapter).
 *
 * This module mirrors the data model published in the official upstream
 * repository: https://github.com/sierra-research/tau2-bench
 *
 * It is an adapter-side structural mirror, NOT a copy of the official Python
 * evaluator. Field names, defaults, and semantics follow the upstream Pydantic
 * models under `src/tau2/data_model/`. The official score can only be produced
 * by the upstream Python evaluator against the real domain environments and
 * LLM judges; this adapter produces deterministic, reproducible protocol
 * evidence only.
 *
 * Upstream provenance is recorded in `data/tau2/upstream-manifest.json`.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'
export type ToolRequestor = 'user' | 'assistant'

/** Mirrors `tau2.data_model.message.ToolCall`. */
export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  requestor: ToolRequestor
}

/** Mirrors `tau2.data_model.message.Message` (half-duplex text representation). */
export interface Message {
  role: Role
  content: string | null
  tool_calls?: ToolCall[] | null
  tool_call_id?: string | null
  name?: string | null
  turn_idx?: number | null
  timestamp?: string | null
}

/** Mirrors `tau2.data_model.tasks.Action`. */
export interface Action {
  action_id: string
  requestor: ToolRequestor
  name: string
  arguments: Record<string, unknown>
  info?: string | null
  compare_args?: string[] | null
}

/** Mirrors `tau2.data_model.tasks.EnvFunctionCall`. */
export interface EnvFunctionCall {
  env_type: ToolRequestor
  func_name: string
  arguments: Record<string, unknown>
}

/** Mirrors `tau2.data_model.tasks.EnvAssertion`. */
export interface EnvAssertion extends EnvFunctionCall {
  assert_value: boolean
  message?: string | null
}

/** Mirrors `tau2.data_model.tasks.RewardType`. */
export const RewardType = {
  DB: 'DB',
  ENV_ASSERTION: 'ENV_ASSERTION',
  NL_ASSERTION: 'NL_ASSERTION',
  ACTION: 'ACTION',
  COMMUNICATE: 'COMMUNICATE',
} as const
export type RewardType = (typeof RewardType)[keyof typeof RewardType]

/** Mirrors `tau2.data_model.tasks.EvaluationCriteria`. */
export interface EvaluationCriteria {
  actions?: Action[] | null
  env_assertions?: EnvAssertion[] | null
  communicate_info?: string[] | null
  nl_assertions?: string[] | null
  reward_basis: RewardType[]
}

/** Mirrors `tau2.data_model.tasks.InitializationData`. */
export interface InitializationData {
  agent_data?: Record<string, unknown> | null
  user_data?: Record<string, unknown> | null
}

/** Mirrors `tau2.data_model.tasks.InitialState`. */
export interface InitialState {
  initialization_data?: InitializationData | null
  initialization_actions?: EnvFunctionCall[] | null
  message_history?: Message[] | null
}

/** Mirrors `tau2.data_model.tasks.StructuredUserInstructions`. */
export interface StructuredUserInstructions {
  domain: string
  reason_for_call: string
  known_info?: string | null
  unknown_info?: string | null
  task_instructions: string
}

/** A task instruction may be a free-form string or a structured block. */
export type UserInstructions = StructuredUserInstructions | string

/** Mirrors `tau2.data_model.tasks.UserScenario`. */
export interface UserScenario {
  persona?: string | null
  instructions: UserInstructions
}

/** Mirrors `tau2.data_model.tasks.Description`. */
export interface ScenarioDescription {
  purpose?: string | null
  relevant_policies?: string | null
  notes?: string | null
}

/** Mirrors `tau2.data_model.tasks.Task`. */
export interface Task {
  id: string
  description?: ScenarioDescription | null
  user_scenario: UserScenario
  ticket?: string | null
  initial_state?: InitialState | null
  evaluation_criteria?: EvaluationCriteria | null
  issues?: unknown[] | null
  required_documents?: string[] | null
  user_tools?: string[] | null
  agent_opener?: string | null
}

/** Mirrors `tau2.data_model.simulation.TerminationReason`. */
export const TerminationReason = {
  USER_STOP: 'user_stop',
  AGENT_STOP: 'agent_stop',
  MAX_STEPS: 'max_steps',
  TIMEOUT: 'timeout',
  TOO_MANY_ERRORS: 'too_many_errors',
  AGENT_ERROR: 'agent_error',
  USER_ERROR: 'user_error',
  INFRASTRUCTURE_ERROR: 'infrastructure_error',
  CONTEXT_WINDOW_EXCEEDED: 'context_window_exceeded',
  UNEXPECTED_ERROR: 'unexpected_error',
} as const
export type TerminationReason = (typeof TerminationReason)[keyof typeof TerminationReason]

/** Termination reasons the upstream evaluator treats as a valid scored run. */
export const SCORED_TERMINATION: ReadonlySet<TerminationReason> = new Set([
  TerminationReason.USER_STOP,
  TerminationReason.AGENT_STOP,
])

/** Mirrors `tau2.data_model.simulation.RewardInfo` (subset relevant to scoring). */
export interface RewardInfo {
  reward: number
  reward_basis: RewardType[] | null
  reward_breakdown: Record<string, number> | null
  db_check?: { db_match: boolean; db_reward: number } | null
  communicate_checks?: Record<string, boolean> | null
  action_checks?: Record<string, boolean> | null
  env_assertions?: Record<string, boolean> | null
  nl_assertions?: Record<string, boolean> | null
  info: Record<string, unknown> | null
}

/** Mirrors `tau2.data_model.simulation.SimulationRun` (subset persisted to lineage). */
export interface SimulationRun {
  id: string
  task_id: string
  trial: number | null
  seed: number | null
  mode: 'text' | 'voice'
  timestamp: string
  start_time: string
  end_time: string
  duration: number
  termination_reason: TerminationReason
  reward_info: RewardInfo | null
  messages: Message[]
  agent_used: string
  adapter_version: string
  upstream_commit: string
}

/** Status of a scored trial, aligned with upstream leaderboard bookkeeping. */
export const TrialStatus = {
  SCORED: 'scored',
  ERROR: 'error',
  UNSCORED: 'unscored',
  MISSING: 'missing',
} as const
export type TrialStatus = (typeof TrialStatus)[keyof typeof TrialStatus]
