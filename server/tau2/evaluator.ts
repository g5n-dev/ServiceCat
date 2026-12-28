/**
 * Deterministic evaluator for the τ²-bench ServiceCat adapter.
 *
 * Mirrors the upstream component evaluators under `src/tau2/evaluator/`:
 * - DB: gold environment replays `evaluation_criteria.actions`; predicted
 *   environment replays the recorded trajectory; DB hashes are compared.
 * - ENV_ASSERTION: each assertion runs against the predicted environment.
 * - ACTION: each reference action is matched against an agent tool call.
 * - COMMUNICATE: substring scorer (the deterministic mode upstream exposes as
 *   `--communicate-scorer substring`). The default semantic LLM judge is NOT
 *   wired and is reported as unavailable.
 * - NL_ASSERTION: LLM-judged; unavailable here, reported as unjudged.
 *
 * The final reward is the product of the components in `reward_basis`, and a
 * prematurely terminated run scores 0 — matching upstream `evaluate_simulation`.
 */

import {
  RewardType,
  SCORED_TERMINATION,
  type Action,
  type EvaluationCriteria,
  type Message,
  type RewardInfo,
  type Task,
  type TerminationReason,
  type ToolCall,
} from './protocol.ts'
import type { EnvironmentAdapter } from './env.ts'

export type EnvFactory = () => EnvironmentAdapter

export interface EvaluationInput {
  messages: Message[]
  terminationReason: TerminationReason
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/,/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Upstream `Action.compare_with_tool_call`. */
export function actionMatches(action: Action, call: ToolCall): boolean {
  if (action.name !== call.name) return false
  const compareArgs = action.compare_args ?? Object.keys(call.arguments)
  if (compareArgs.length === 0) return true
  const toolArgs = Object.fromEntries(compareArgs.map((k) => [k, call.arguments[k]]))
  const actionArgs = Object.fromEntries(compareArgs.map((k) => [k, action.arguments[k]]))
  return JSON.stringify(toolArgs) === JSON.stringify(actionArgs)
}

function agentToolCalls(messages: Message[]): ToolCall[] {
  const calls: ToolCall[] = []
  for (const m of messages) {
    if (m.role === 'assistant') calls.push(...(m.tool_calls ?? []))
  }
  return calls
}

function agentTexts(messages: Message[]): string {
  return messages
    .filter((m) => m.role === 'assistant' && typeof m.content === 'string')
    .map((m) => m.content ?? '')
    .join('\n')
}

function applyTaskInit(env: EnvironmentAdapter, task: Task): void {
  env.applyInitialization(
    task.initial_state?.initialization_data ?? null,
    task.initial_state?.initialization_actions ?? null,
    task.initial_state?.message_history ?? null,
  )
}

function replayLive(env: EnvironmentAdapter, messages: Message[]): void {
  for (const m of messages) {
    for (const call of m.tool_calls ?? []) {
      env.makeToolCall(call.requestor, call.name, call.arguments)
    }
  }
}

function evaluateDb(
  task: Task,
  criteria: EvaluationCriteria,
  input: EvaluationInput,
  makeEnv: EnvFactory,
): { dbReward: number; dbMatch: boolean; info: Record<string, unknown> } {
  const predicted = makeEnv()
  applyTaskInit(predicted, task)
  replayLive(predicted, input.messages)

  const gold = makeEnv()
  applyTaskInit(gold, task)
  for (const action of criteria.actions ?? []) {
    try {
      gold.makeToolCall(action.requestor, action.name, action.arguments)
    } catch {
      // Upstream logs a warning and continues; same behavior here.
    }
  }

  const agentMatch = predicted.getDbHash() === gold.getDbHash()
  const userMatch = predicted.getUserDbHash() === gold.getUserDbHash()
  const dbMatch = agentMatch && userMatch
  return {
    dbReward: dbMatch ? 1 : 0,
    dbMatch,
    info: {
      predictedAgentDb: predicted.getDbHash(),
      goldAgentDb: gold.getDbHash(),
      agentMatch,
      userMatch,
    },
  }
}

function evaluateEnvAssertions(
  criteria: EvaluationCriteria,
  predicted: EnvironmentAdapter,
): { reward: number; checks: Record<string, boolean> } {
  const checks: Record<string, boolean> = {}
  for (const assertion of criteria.env_assertions ?? []) {
    let pass = false
    try {
      pass = predicted.runEnvAssertion(assertion)
    } catch {
      pass = false
    }
    checks[assertion.func_name] = pass
  }
  return { reward: Object.values(checks).every(Boolean) ? 1 : 0, checks }
}

function evaluateActions(
  criteria: EvaluationCriteria,
  messages: Message[],
): { reward: number; checks: Record<string, boolean> } {
  const calls = agentToolCalls(messages)
  const checks: Record<string, boolean> = {}
  for (const action of criteria.actions ?? []) {
    const hit = calls.some((call) => actionMatches(action, call))
    checks[action.action_id] = hit
  }
  return { reward: Object.values(checks).every(Boolean) ? 1 : 0, checks }
}

function evaluateCommunicate(
  criteria: EvaluationCriteria,
  messages: Message[],
): { reward: number; checks: Record<string, boolean>; judge: string } {
  const haystack = normalizeText(agentTexts(messages))
  const checks: Record<string, boolean> = {}
  for (const item of criteria.communicate_info ?? []) {
    checks[item] = haystack.includes(normalizeText(item))
  }
  return { reward: Object.values(checks).every(Boolean) ? 1 : 0, checks, judge: 'substring' }
}

export interface EvaluateOptions {
  makeEnvironment: EnvFactory
}

/**
 * Evaluate one simulation trajectory. Returns a RewardInfo aligned to the
 * upstream schema. NL assertions that cannot be LLM-judged are left null and
 * excluded from the product.
 */
export function evaluateSimulation(task: Task, input: EvaluationInput, options: EvaluateOptions): RewardInfo {
  if (!SCORED_TERMINATION.has(input.terminationReason)) {
    return {
      reward: 0,
      reward_basis: null,
      reward_breakdown: null,
      info: { note: `Premature termination: ${input.terminationReason}` },
    }
  }
  const criteria = task.evaluation_criteria
  if (!criteria) {
    return { reward: 1, reward_basis: null, reward_breakdown: null, info: { note: 'No evaluation criteria' } }
  }

  const basis = new Set(criteria.reward_basis)
  const breakdown: Record<string, number> = {}
  let reward = 1
  const info: Record<string, unknown> = {}

  const predicted = options.makeEnvironment()
  applyTaskInit(predicted, task)
  replayLive(predicted, input.messages)

  let dbCheck: RewardInfo['db_check'] = null
  let communicateChecks: RewardInfo['communicate_checks'] = null
  let actionChecks: RewardInfo['action_checks'] = null
  let envAssertions: RewardInfo['env_assertions'] = null
  let nlAssertions: RewardInfo['nl_assertions'] = null

  if (basis.has(RewardType.DB) || basis.has(RewardType.ENV_ASSERTION)) {
    const db = evaluateDb(task, criteria, input, options.makeEnvironment)
    dbCheck = { db_match: db.dbMatch, db_reward: db.dbReward }
    info.env = db.info
    if (basis.has(RewardType.DB)) {
      breakdown[RewardType.DB] = db.dbReward
      reward *= db.dbReward
    }
  }

  if (basis.has(RewardType.ENV_ASSERTION)) {
    const env = evaluateEnvAssertions(criteria, predicted)
    envAssertions = env.checks
    breakdown[RewardType.ENV_ASSERTION] = env.reward
    reward *= env.reward
  }

  if (basis.has(RewardType.ACTION)) {
    const act = evaluateActions(criteria, input.messages)
    actionChecks = act.checks
    breakdown[RewardType.ACTION] = act.reward
    reward *= act.reward
  }

  if (basis.has(RewardType.COMMUNICATE)) {
    const comm = evaluateCommunicate(criteria, input.messages)
    communicateChecks = comm.checks
    info.communicate = { judge: comm.judge }
    breakdown[RewardType.COMMUNICATE] = comm.reward
    reward *= comm.reward
  }

  if (basis.has(RewardType.NL_ASSERTION)) {
    nlAssertions = null
    info.nl = {
      available: false,
      note: 'NL assertions require the upstream LLM judge; unavailable in this deterministic adapter.',
      assertions: criteria.nl_assertions,
    }
    // Not fabricated: excluded from the product and reported as unjudged.
  }

  return {
    reward,
    reward_basis: criteria.reward_basis,
    reward_breakdown: breakdown,
    db_check: dbCheck,
    communicate_checks: communicateChecks,
    action_checks: actionChecks,
    env_assertions: envAssertions,
    nl_assertions: nlAssertions,
    info,
  }
}
