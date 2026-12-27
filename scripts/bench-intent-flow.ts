// Isolate planning cost from disk, transport, and actual tool execution.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { flowError } from '../flowRules.ts'
import { seed } from '../server/seed.ts'
import { planTurn } from '../server/intent.ts'

for (const count of [5, 250]) {
  const state = structuredClone(seed(false))
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  const end = flow.edges.pop()!
  for (let n = flow.nodes.length; n < count; n++) {
    const id = 'wait-' + n
    flow.nodes.push({ id, type: 'wait', value: '0', label: '等待', x: n * 100, y: 0 })
    flow.edges.push({ id: 'edge-' + n, source: end.source, target: id })
    end.source = id
  }
  flow.edges.push(end)
  assert.equal(flowError(flow), undefined)
  const text = '帮我查一下昨天的订单，如果还没发货就取消'
  const plan = () => planTurn(state, 'mia', text)
  const expected = plan()
  assert.deepEqual(
    expected.map((p) => p.calls.map((c) => [c.id, c.approval])),
    [[['order.cancel', true]], [['order.query', false]]],
  )
  assert.deepEqual(
    expected.map((p) => p.nodeIds?.length),
    [count, count - 1],
  )
  for (const [name, run] of [
    ['plan', plan],
    ['validate', () => flowError(flow)],
  ] as const) {
    for (let n = 0; n < 100; n++) run()
    const micros: number[] = []
    for (let n = 0; n < 1000; n++) {
      const start = performance.now()
      run()
      micros.push((performance.now() - start) * 1000)
    }
    micros.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        nodes: count,
        name,
        samples: micros.length,
        p50us: +micros[499].toFixed(2),
        p95us: +micros[949].toFixed(2),
      }),
    )
  }
}
