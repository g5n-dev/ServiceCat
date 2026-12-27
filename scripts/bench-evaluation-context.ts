// Same final text, different expected routes. Include source resolution
// and replay in measured time. No stored receipt, model or task is reused.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { Evaluation, Session } from '../shared.ts'
import { maxBranchHistory } from '../sandbox.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { seed } from '../server/seed.ts'
import { latency } from './bench-stats.ts'

for (const prefix of [0, 2, maxBranchHistory]) {
  const state = seed(false)
  const text = 'SC20260518'
  const inputs = Array<string>(Math.max(0, prefix - 2)).fill('营业时间')
  if (prefix) inputs.push('取消订单', '查物流 SC20260519')
  inputs.push(text)
  const session: Session = {
    id: 'source',
    name: '',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: inputs.map((text, i) => ({ id: String(i), role: 'user', text, createdAt: i })),
  }
  state.sessions = [session]
  const sample: Evaluation = {
    agentId: session.agentId,
    id: 'sample',
    text,
    expected: prefix ? 'order.cancel' : 'order.query',
    origin: { kind: 'turn', sessionId: session.id, messageId: String(prefix) },
  }
  const prepare = prepareEvaluations(state)
  const run = () => prepare(sample).plan()
  assert.equal(prepare(sample).contextCount, prefix)
  const times: number[] = []
  for (let i = -25; i < 250; i++) {
    const start = performance.now()
    const plans = run()
    const elapsed = performance.now() - start
    assert.equal(plans.length, 1)
    assert.equal(plans[0].intent.type, sample.expected)
    assert.equal(plans[0].intent.entities.orderId, text)
    assert.deepEqual(
      plans[0].calls.map((c) => [c.id, c.approval]),
      [[sample.expected, !!prefix]],
    )
    if (i >= 0) times.push(elapsed)
  }
  assert.equal(state.tasks.length, 0)
  assert.equal(session.intents.length, 0)
  console.log(JSON.stringify({ name: 'replay', prefix, expected: sample.expected, ...latency(times) }))
}
