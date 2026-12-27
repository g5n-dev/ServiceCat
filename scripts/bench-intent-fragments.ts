// Same historical request and positive replacement in each run. Check the
// selected order and every proposed capability outside the timed section.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { seed } from '../server/seed.ts'
import { latency } from './bench-stats.ts'

const state = seed(false)
const text = '不要取消订单 SC20260518，改为申请退款 SC20260519'
const inputs = ['取消订单 SC20260518', text]
state.sessions = [
  {
    id: 'source',
    agentId: 'mia',
    name: '',
    channel: 'voice',
    status: 'active',
    createdAt: 0,
    updatedAt: 1,
    messages: inputs.map((value, index) => ({
      id: String(index),
      text: value,
      role: 'user',
      createdAt: index,
    })),
    intents: [],
  },
]
const before = structuredClone([state.sessions, state.tasks, state.orders])
const prepare = prepareEvaluations(state)
const example = {
  agentId: 'mia',
  id: 'correction',
  text,
  expected: 'order.refund',
  origin: { kind: 'turn' as const, sessionId: 'source', messageId: '1' },
}
const times: number[] = []
const batch = 100
for (let i = -15; i < 60; i++) {
  const start = performance.now()
  const planned = Array.from({ length: batch }, () => prepare(example).plan())
  const elapsed = performance.now() - start
  for (const plans of planned) {
    assert.equal(plans.length, 1)
    assert.equal(plans[0].intent.entities.orderId, 'SC20260519')
    assert.equal(plans[0].inputText, '申请退款 SC20260519')
    assert.deepEqual(
      plans[0].calls.map((c) => [c.id, c.approval]),
      [['order.refund', true]],
    )
  }
  if (i >= 0) times.push(elapsed)
}
assert.deepEqual([state.sessions, state.tasks, state.orders], before)
console.log(JSON.stringify({ name: 'correction', batch, ...latency(times) }))
