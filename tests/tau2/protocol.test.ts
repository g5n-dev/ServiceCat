import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateTask, validateTasks, SchemaError } from '../../server/tau2/schema.ts'
import { actionMatches } from '../../server/tau2/evaluator.ts'
import { RewardType, type Action, type ToolCall } from '../../server/tau2/protocol.ts'

test('criteria default reward_basis to DB + COMMUNICATE when present', () => {
  const task = validateTask({
    id: 't1',
    user_scenario: { instructions: 'Do the thing' },
    evaluation_criteria: {},
  })
  assert.deepEqual(task.evaluation_criteria?.reward_basis, [RewardType.DB, RewardType.COMMUNICATE])
})

test('absent evaluation criteria stays null', () => {
  const task = validateTask({ id: 't2', user_scenario: { instructions: 'x' } })
  assert.equal(task.evaluation_criteria, null)
})

test('accepts a free-form string instruction and a structured instruction', () => {
  const str = validateTask({ id: 's', user_scenario: { instructions: 'free form' } })
  assert.equal(typeof str.user_scenario.instructions, 'string')

  const structured = validateTask({
    id: 'o',
    user_scenario: {
      instructions: {
        domain: 'airline',
        reason_for_call: 'cancel',
        known_info: 'Emma',
        unknown_info: null,
        task_instructions: 'refuse',
      },
    },
  })
  assert.equal((structured.user_scenario.instructions as { domain: string }).domain, 'airline')
})

test('rejects an unknown reward type', () => {
  assert.throws(
    () =>
      validateTask({
        id: 'bad',
        user_scenario: { instructions: 'x' },
        evaluation_criteria: { reward_basis: ['BASETYPE'] },
      }),
    SchemaError,
  )
})

test('validateTasks rejects a non-array', () => {
  assert.throws(() => validateTasks({ not: 'array' }), SchemaError)
})

test('action matches tool call with compare_args semantics', () => {
  const action: Action = {
    action_id: 'a1',
    requestor: 'assistant',
    name: 'update_task_status',
    arguments: { task_id: 'task_1', status: 'completed' },
    compare_args: ['task_id'],
  }
  const hit = actionMatches(action, {
    id: '',
    name: 'update_task_status',
    arguments: { task_id: 'task_1', status: 'pending' },
    requestor: 'assistant',
  } as ToolCall)
  assert.equal(hit, true)

  const wrong = actionMatches(action, {
    id: '',
    name: 'update_task_status',
    arguments: { task_id: 'task_2' },
    requestor: 'assistant',
  } as ToolCall)
  assert.equal(wrong, false)
})

test('empty compare_args means name match only', () => {
  const action: Action = {
    action_id: 'a2',
    requestor: 'assistant',
    name: 'transfer_to_human_agents',
    arguments: { summary: 'x' },
    compare_args: [],
  }
  const hit = actionMatches(action, {
    id: '',
    name: 'transfer_to_human_agents',
    arguments: { summary: 'y' },
    requestor: 'assistant',
  } as ToolCall)
  assert.equal(hit, true)
})
