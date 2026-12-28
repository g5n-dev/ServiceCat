// node --import tsx scripts/bench-order-verification.ts
// Measure immutable approval checks separately from planner, network and
// scheduling. Include long internal separators as a correctness control.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'
import { inspectPlan } from '../server/taskPlan.ts'
import { useOrderReceipt } from '../server/orderReply.ts'

function measure(name: string, size: number, run: () => boolean, count = 500) {
  const samples: number[] = []
  for (let n = -Math.min(40, Math.floor(count / 3)); n < count; n++) {
    const start = performance.now()
    const ok = run()
    const elapsed = (performance.now() - start) * 1000
    assert.ok(ok, name)
    if (n >= 0) samples.push(elapsed)
  }
  samples.sort((a, b) => a - b)
  const rank = (p: number) => Number(samples[Math.ceil(p * count) - 1].toFixed(3))
  console.log(JSON.stringify({ name, size, n: count, p50us: rank(0.5), p95us: rank(0.95) }))
}

for (const prefix of [0, 40, 200]) {
  for (const split of [false, true]) {
    const state = seed(false)
    const session: Session = {
      id: 's',
      agentId: 'mia',
      name: '模拟',
      status: 'active',
      channel: 'chat',
      intents: [],
      messages: [],
      createdAt: 0,
      updatedAt: 0,
    }
    state.sessions.push(session)
    const runtime = createRuntime({
      state,
      save() {},
      emit() {},
      decrypt: () => assert.fail('No credentials'),
      generate: async () => assert.fail('No external model'),
    })
    try {
      for (let i = 0; i < prefix; i++) await runtime.send('s', '营业时间')
      for (const text of split ? ['未发货才退款', 'SC20260518'] : ['未发货才退款 SC20260518'])
        await runtime.send('s', text)
      const job = state.tasks.find((j) => j.capabilityId === 'order.refund')!
      const intent = session.intents.find((i) => i.id === job.intentId)!
      assert.equal(job.status, 'waiting_approval')
      const before = structuredClone([session, state.orders, state.tasks])
      measure(
        split ? 'slot' : 'direct',
        prefix,
        () => typeof inspectPlan(state, session, intent, job) !== 'string',
      )
      assert.deepEqual([session, state.orders, state.tasks], before)
    } finally {
      runtime.close()
    }
  }
}
measure('neutral', 0, () => !useOrderReceipt('order.query', 'order.query', '已核对 {{result}}'))
for (const size of [1000, 2000, 4000, 8000]) {
  const label = '已核对' + '：'.repeat(size) + '已取消{{result}}'
  measure('internal-separators', size, () => useOrderReceipt('order.query', 'order.query', label), 10)
}
