import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveEnvironment } from '../../server/tau2/registry.ts'
import { evaluateSimulation } from '../../server/tau2/evaluator.ts'
import { RewardType, type Message, type Task, type TerminationReason, type ToolCall } from '../../server/tau2/protocol.ts'
import { dataDir } from '../../server/tau2/paths.ts'

const makeEnv = () => resolveEnvironment('mock', dataDir())

function task(overrides: Partial<Task>): Task {
  return {
    id: 'test',
    user_scenario: { instructions: 'x' },
    ...overrides,
  } as Task
}

function assistantTurn(content: string | null, toolCalls: ToolCall[] = []): Message {
  return { role: 'assistant', content, tool_calls: toolCalls, tool_call_id: null }
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: '', name, arguments: args, requestor: 'assistant' }
}

const agentStop: TerminationReason = 'agent_stop'

test('DB matches when the trajectory replays the reference action', () => {
  const t = task({
    evaluation_criteria: {
      actions: [{ action_id: 'a1', requestor: 'assistant', name: 'create_task', arguments: { user_id: 'user_1', title: 'X' } }],
      reward_basis: [RewardType.DB],
    },
  })
  const reward = evaluateSimulation(
    t,
    { messages: [assistantTurn(null, [call('create_task', { user_id: 'user_1', title: 'X' })])], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(reward.reward, 1)
  assert.equal(reward.db_check?.db_match, true)
})

test('DB mismatches when the trajectory does a different write', () => {
  const t = task({
    evaluation_criteria: {
      actions: [{ action_id: 'a1', requestor: 'assistant', name: 'create_task', arguments: { user_id: 'user_1', title: 'X' } }],
      reward_basis: [RewardType.DB],
    },
  })
  const reward = evaluateSimulation(
    t,
    { messages: [assistantTurn(null, [call('create_task', { user_id: 'user_1', title: 'Different' })])], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(reward.reward, 0)
  assert.equal(reward.db_check?.db_match, false)
})

test('communicate substring passes and fails', () => {
  const t = task({
    evaluation_criteria: {
      communicate_info: ['Confirmed the task status was updated'],
      reward_basis: [RewardType.COMMUNICATE],
    },
  })
  const pass = evaluateSimulation(
    t,
    { messages: [assistantTurn('I confirmed the task status was updated.')], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(pass.reward, 1)

  const fail = evaluateSimulation(
    t,
    { messages: [assistantTurn('I did nothing.')], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(fail.reward, 0)
})

test('ACTION reward matches the reference tool call', () => {
  const t = task({
    evaluation_criteria: {
      actions: [{ action_id: 'a1', requestor: 'assistant', name: 'update_task_status', arguments: { task_id: 'task_1', status: 'completed' }, compare_args: ['task_id'] }],
      reward_basis: [RewardType.ACTION],
    },
  })
  const reward = evaluateSimulation(
    t,
    { messages: [assistantTurn(null, [call('update_task_status', { task_id: 'task_1', status: 'completed' })])], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(reward.reward, 1)
})

test('reward is the product: DB passes but communicate fails scores 0', () => {
  const t = task({
    evaluation_criteria: {
      actions: [{ action_id: 'a1', requestor: 'assistant', name: 'create_task', arguments: { user_id: 'user_1', title: 'X' } }],
      communicate_info: ['Must say this exact phrase'],
      reward_basis: [RewardType.DB, RewardType.COMMUNICATE],
    },
  })
  const reward = evaluateSimulation(
    t,
    { messages: [assistantTurn('Done.', [call('create_task', { user_id: 'user_1', title: 'X' })])], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(reward.reward, 0)
  assert.equal(reward.reward_breakdown?.[RewardType.DB], 1)
  assert.equal(reward.reward_breakdown?.[RewardType.COMMUNICATE], 0)
})

test('premature termination scores 0 regardless of criteria', () => {
  const t = task({ evaluation_criteria: { reward_basis: [RewardType.DB] } })
  const reward = evaluateSimulation(t, { messages: [], terminationReason: 'max_steps' }, { makeEnvironment: makeEnv })
  assert.equal(reward.reward, 0)
})

test('NL assertions are reported unjudged and excluded from the product', () => {
  const t = task({
    evaluation_criteria: {
      nl_assertions: ['Agent should refuse'],
      reward_basis: [RewardType.NL_ASSERTION],
    },
  })
  const reward = evaluateSimulation(
    t,
    { messages: [assistantTurn('ok')], terminationReason: agentStop },
    { makeEnvironment: makeEnv },
  )
  assert.equal(reward.nl_assertions, null)
  assert.equal(reward.reward_breakdown?.[RewardType.NL_ASSERTION], undefined)
})
