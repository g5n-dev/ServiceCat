import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectToServiceCat, capabilityForTool } from '../../server/tau2/bridge.ts'
import type { LineageRecord } from '../../server/tau2/lineage.ts'

function record(overrides: Partial<LineageRecord>): LineageRecord {
  return {
    id: 'sim-1',
    task_id: 't1',
    trial: 0,
    seed: 1,
    mode: 'text',
    timestamp: '',
    start_time: '',
    end_time: '',
    duration: 0,
    termination_reason: 'agent_stop',
    reward_info: { reward: 1, reward_basis: null, reward_breakdown: null, info: null },
    messages: [],
    agent_used: 'stub',
    adapter_version: '0.1.0',
    upstream_commit: 'x',
    taskRef: { id: 't1', purpose: null, reward_basis: null },
    taskPrompt: 'Do it',
    envHashes: { agent: null, user: null },
    ...overrides,
  }
}

test('maps tool kinds to ServiceCat capabilities', () => {
  assert.equal(capabilityForTool('create_task'), 'write')
  assert.equal(capabilityForTool('get_users'), 'read')
  assert.equal(capabilityForTool('assert_task_status'), 'verify')
  assert.equal(capabilityForTool('transfer_to_human_agents'), 'transfer')
})

test('projects trajectory into session, intents, tasks and a complete decision', () => {
  const r = record({
    messages: [
      { role: 'user', content: 'Cancel please', tool_calls: null, tool_call_id: null },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', name: 'update_task_status', arguments: { task_id: 'task_1' }, requestor: 'assistant' }],
      },
      { role: 'tool', content: 'ok', tool_calls: null, tool_call_id: 'c1' },
    ],
  })
  const session = projectToServiceCat(r)
  assert.equal(session.messages.length, 3)
  assert.equal(session.intents.length, 1)
  assert.equal(session.intents[0].type, 'update_task_status')
  assert.equal(session.intents[0].capability, 'write')
  assert.equal(session.tasks.length, 1)
  assert.equal(session.decision.action, 'complete')
})

test('failed reward maps to a fail decision', () => {
  const r = record({ reward_info: { reward: 0, reward_basis: null, reward_breakdown: null, info: null } })
  const session = projectToServiceCat(r)
  assert.equal(session.decision.action, 'fail')
})
