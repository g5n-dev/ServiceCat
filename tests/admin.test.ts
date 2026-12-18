import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seed } from '../server/seed.ts'
import { bucketFor, costs, intentRows, question, reasonFor } from '../web/adminData.ts'

test('intent reports use recorded messages and distinguish outcomes from coverage', () => {
  const state = seed(true)
  const rows = intentRows(state.sessions, 0)
  assert.ok(rows.length)
  const { session, intent } = rows.find((x) => x.intent.status === 'unknown')!
  assert.ok(question(session, intent))
  assert.equal(reasonFor(intent), '未识别意图')
  assert.equal(bucketFor(intent), 'missed')
  assert.equal(bucketFor({ ...intent, status: 'provisional' }), null)
  assert.equal(bucketFor({ ...intent, status: 'cancelled' }), null)
  assert.equal(bucketFor({ ...intent, status: 'interrupted' }), 'interrupted')
  assert.equal(bucketFor({ ...intent, status: 'failed' }), 'failed')
  assert.equal(bucketFor({ ...intent, status: 'waiting_approval' }), 'active')
  assert.equal(bucketFor({ ...intent, status: 'completed' }), 'completed')
  assert.deepEqual(intentRows(state.sessions, Date.now() + 60000), [])
})
test('cost estimates include completed calls only, priced per million tokens', () => {
  const state = seed(true)
  const base = state.events[0]
  const events = [
    { ...base, type: 'model.completed', data: { inputTokens: 1_000_000, outputTokens: 200_000 } },
    { ...base, type: 'model.failed', data: { inputTokens: 1_000_000 } },
    { ...base, type: 'model.completed', data: {} },
  ]
  const result = costs(events, { inputPrice: 1.4, outputPrice: 3 })
  assert.deepEqual(result, { input: 1_000_000, output: 200_000, count: 2, total: 2 })
})
