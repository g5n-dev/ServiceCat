import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flowError, indexFlow } from '../flowRules.ts'
import { indexRoute, planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'

const mixed = '帮我查一下昨天的订单，如果还没发货就取消'
function scenario() {
  const state = structuredClone(seed(false))
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  return { state, flow }
}

test('同句双意图只读取一次长流程拓扑，分别记录路径、等待、审批和结束节点', () => {
  const { state, flow } = scenario()
  const end = flow.edges.pop()!
  for (let k = 5; k < 250; k++) {
    const id = 'w' + k
    flow.nodes.push({ id, type: 'wait', label: '等待', value: String(k), x: 0, y: 0 })
    flow.edges.push({ id: 'e-w' + k, source: end.source, target: id })
    end.source = id
  }
  flow.edges.push(end)
  assert.equal(flowError(flow, state.rules), undefined)
  const original = flow.edges
  let read = 0
  Object.defineProperty(flow, 'edges', {
    get() {
      read++
      return original
    },
  })
  const run = () => planTurn(state, 'mia', mixed, undefined, () => [])
  const [cancel, query] = run()
  assert.equal(read, 1)
  assert.deepEqual(
    cancel.conditions?.map((c) => c.branch),
    ['yes'],
  )
  assert.deepEqual(
    query.conditions?.map((c) => c.branch),
    ['no'],
  )
  assert.deepEqual(cancel.calls, [{ id: 'order.cancel', approval: true, waitMs: 0 }])
  assert.deepEqual(query.calls, [{ id: 'order.query', approval: false, waitMs: 0 }])
  assert.equal(cancel.nodeIds?.length, 250)
  assert.equal(query.nodeIds?.length, 249)
  const waits = Array.from({ length: 245 }, (_, k) => 'w' + (k + 5))
  assert.deepEqual(cancel.nodeIds, ['start', 'if', 'check', 'call', ...waits, 'reply'])
  assert.deepEqual(query.nodeIds, ['start', 'if', 'call', ...waits, 'reply'])
  assert.deepEqual(
    cancel.edgeIds,
    original.filter((e) => e.branch !== 'no').map((e) => e.id),
  )
  assert.deepEqual(
    query.edgeIds,
    original.filter((e) => e.branch !== 'yes' && e.source !== 'check').map((e) => e.id),
  )
  assert.equal(cancel.waitMs, (245 * (5 + 249)) / 2)
  assert.equal(query.waitMs, cancel.waitMs)
  // Retaining the same flow, arrays and node IDs must not freeze condition or edge choices.
  original[0] = { ...original[0], target: 'call' }
  const revised = run()
  assert.equal(read, 2)
  assert.ok(revised.every((p) => p.conditions === undefined && !p.nodeIds?.includes('check')))
  assert.deepEqual(cancel.nodeIds?.slice(0, 3), ['start', 'if', 'check'])
})

test('知识回调替换后继连线后，后续业务必须重新读取拓扑并拒绝缺失目标', () => {
  const { state, flow } = scenario()
  state.rules.find((r) => r.type === 'knowledge.query')!.priority = 900
  flow.nodes.push(
    { ...flow.nodes[0], id: 'faq', value: 'knowledge.query' },
    { ...flow.nodes.at(-1)!, id: 'hours', value: '九点营业' },
  )
  flow.edges.push({ id: 'hours-edge', source: 'faq', target: 'hours' })
  assert.equal(flowError(flow, state.rules), undefined)
  let calls = 0
  const [faq, delivery] = planTurn(state, 'mia', '营业时间和查物流 SC20260518', undefined, () => {
    calls++
    flow.edges[0] = { ...flow.edges[0], target: 'gone' }
    return []
  })
  assert.equal(calls, 1)
  assert.deepEqual(faq.nodeIds, ['faq', 'hours'])
  assert.equal(delivery.intent.type, 'logistics.query')
  assert.equal(delivery.intent.reason, '找不到下一个流程节点')
  assert.deepEqual(delivery.calls, [])
})

test('外部路由器逐项调用，环和重复出边不污染另一条分支，图校验仍拒绝重复标识', () => {
  const { state, flow } = scenario()
  const count: number[] = []
  const plans = planTurn(state, 'mia', mixed, undefined, undefined, undefined, undefined, (graph) => {
    count.push(graph.nodes.length)
    return indexRoute(graph)
  })
  assert.deepEqual(count, [5, 5])
  assert.deepEqual(
    plans.map((p) => p.intent.status),
    ['matched', 'matched'],
  )
  const yes = flow.edges.find((e) => e.branch === 'yes')!
  const original = yes.target
  yes.target = 'if'
  const [cycle, query] = planTurn(state, 'mia', mixed)
  assert.equal(cycle.intent.reason, '流程中存在循环')
  assert.deepEqual(cycle.nodeIds, ['start', 'if'])
  assert.deepEqual(cycle.calls, [])
  assert.equal(query.intent.status, 'matched')
  yes.target = original
  flow.edges.push({ ...yes, id: 'duplicate-edge' })
  assert.equal(planTurn(state, 'mia', mixed)[0].intent.reason, '存在多条出边，执行顺序不明确')
  flow.edges.pop()
  const duplicate = { ...flow.nodes[1], label: '重名条件' }
  flow.nodes.push(duplicate)
  assert.equal(indexFlow(flow).byId.get(duplicate.id), duplicate)
  assert.equal(flowError(flow, state.rules), '节点标识重复')
})
