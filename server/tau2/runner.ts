/**
 * Half-duplex simulation runner for the τ²-bench adapter.
 *
 * Drives the turn loop: policy system message → agent turn (tool calls execute
 * against the environment) → user turn, until a participant stops or the
 * step cap is reached. The agent and user are injected seams, so the same
 * runner can drive deterministic stubs, the ServiceCat production agent, or a
 * future LLM agent. The evaluated trajectory, reward, and lineage are
 * produced here.
 */

import { randomUUID } from 'node:crypto'
import { resolveEnvironment } from './registry.ts'
import { evaluateSimulation, type EnvFactory } from './evaluator.ts'
import type { AdapterAgent } from './agent.ts'
import type { UserSimulator } from './user.ts'
import { getManifest } from './provenance.ts'
import { ADAPTER_VERSION } from './provenance.ts'
import type { Message, RewardInfo, Task, TerminationReason } from './protocol.ts'
import type { EnvironmentAdapter } from './env.ts'
import { instructionText } from './schema.ts'

export interface RunOptions {
  task: Task
  domain: string
  language: string
  dataDir: string
  agent: AdapterAgent
  user: UserSimulator
  trial: number
  seed: number
  maxSteps: number
  now?: () => number
}

export function runSimulation(options: RunOptions): {
  messages: Message[]
  terminationReason: TerminationReason
  rewardInfo: RewardInfo
  envHashes: { agent: string | null; user: string | null }
  env: EnvironmentAdapter
} {
  const { task, domain, dataDir, agent, user, maxSteps } = options

  const env = resolveEnvironment(domain, dataDir)
  env.applyInitialization(
    task.initial_state?.initialization_data ?? null,
    task.initial_state?.initialization_actions ?? null,
    task.initial_state?.message_history ?? null,
  )

  const history: Message[] = [
    { role: 'system', content: `Domain: ${domain}\n\n${env.policy}`, tool_calls: null, tool_call_id: null },
  ]
  if (task.agent_opener) {
    history.push({ role: 'assistant', content: task.agent_opener, tool_calls: null, tool_call_id: null })
  }

  agent.start(task, env)
  user.start(task)

  let terminationReason: TerminationReason = 'max_steps'
  let steps = 0

  while (steps < maxSteps) {
    // Agent turn.
    const agentTurn = agent.nextTurn(history)
    history.push(agentTurn.message)
    for (const call of agentTurn.message.tool_calls ?? []) {
      let result: unknown
      try {
        result = env.makeToolCall(call.requestor, call.name, call.arguments)
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) }
      }
      history.push({
        role: 'tool',
        content: typeof result === 'string' ? result : JSON.stringify(result),
        tool_calls: null,
        tool_call_id: call.id || call.name,
        name: call.name,
      })
    }
    if (agentTurn.stop) {
      terminationReason = 'agent_stop'
      break
    }

    // User turn.
    const userMessage = user.generateNextMessage(history)
    if (userMessage === null) {
      terminationReason = 'user_stop'
      break
    }
    history.push(userMessage)
    steps += 1
  }

  const makeEnvironment: EnvFactory = () => resolveEnvironment(domain, dataDir)
  const rewardInfo = evaluateSimulation(task, { messages: history, terminationReason }, { makeEnvironment })

  agent.stop()
  user.stop()

  return {
    messages: history,
    terminationReason,
    rewardInfo,
    envHashes: { agent: env.getDbHash(), user: env.getUserDbHash() },
    env,
  }
}

/** Assemble the lineage record for a completed run. */
export function buildLineageRecord(
  options: RunOptions,
  output: {
    messages: Message[]
    terminationReason: TerminationReason
    rewardInfo: import('./protocol.ts').RewardInfo
    envHashes: { agent: string | null; user: string | null }
  },
): import('./lineage.ts').LineageRecord {
  const manifest = getManifest(options.dataDir)
  const started = new Date(0).toISOString()
  return {
    id: randomUUID(),
    task_id: options.task.id,
    trial: options.trial,
    seed: options.seed,
    mode: 'text',
    timestamp: started,
    start_time: started,
    end_time: started,
    duration: 0,
    termination_reason: output.terminationReason,
    reward_info: output.rewardInfo,
    messages: output.messages,
    agent_used: options.agent.name,
    adapter_version: ADAPTER_VERSION,
    upstream_commit: manifest.commit,
    taskRef: {
      id: options.task.id,
      purpose: options.task.description?.purpose ?? null,
      reward_basis: options.task.evaluation_criteria?.reward_basis ?? null,
    },
    taskPrompt: instructionText(options.task.user_scenario.instructions),
    envHashes: output.envHashes,
  }
}
