import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flowError, conditionMatches, parseCondition } from '../flowRules.ts'
import { planPreview, planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import type { Flow } from '../shared.ts'

function flow(kind: 'model' | 'handoff'): Flow {
  return {
    id: 'empty-' + kind,
    name: '空节点契约',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', value: 'knowledge.query', label: '咨询', x: 0, y: 0 },
      { id: 'empty', type: kind, value: '  ', label: '空节点', x: 0, y: 0 },
      { id: 'reply', type: 'reply', value: '这是静态回复', label: '回复', x: 0, y: 0 },
    ],
    edges: [
      { id: 'first', source: 'start', target: 'empty' },
      { id: 'second', source: 'empty', target: 'reply' },
    ],
  }
}

test('orderId 条件与实体共用大小写规范化，预览和实跑选择同一分支', () => {
  const state = seed(false)
  const selected = state.flows[0]
  state.agents[0].flowId = selected.id
  const condition = selected.nodes.find((node) => node.type === 'condition')!
  condition.value = 'orderId= sc20260518 '
  const parsed = parseCondition(condition.value, state.rules)
  assert.notEqual(typeof parsed, 'string')
  if (typeof parsed === 'string') return
  const preview = planPreview(state, state.agents[0].id, '查订单 SC20260518')
  assert.equal(conditionMatches(parsed, preview.intent, '查订单 SC20260518'), true)
  assert.equal(preview.traces[0].conditions[0].branch, 'yes')
  const [live] = planTurn(state, state.agents[0].id, '查订单 SC20260518')
  assert.equal(live.conditions?.[0].branch, preview.traces[0].conditions[0].branch)
  assert.deepEqual(
    live.calls.map((call) => call.id),
    ['order.query'],
  )
  assert.equal(live.calls[0].approval, true)
})

test('空 model/handoff 节点在保存契约中拒绝，旧数据编译也不进入模型或转人工', () => {
  for (const kind of ['model', 'handoff'] as const) {
    const invalid = flow(kind)
    assert.match(flowError(invalid, seed(false).rules) ?? '', /请补全/)
    const state = seed(false)
    state.flows = [invalid]
    state.agents[0].flowId = invalid.id
    const [plan] = planTurn(state, state.agents[0].id, '营业时间')
    assert.equal(plan.model, undefined)
    assert.equal(plan.handoff, undefined)
    assert.equal(plan.reply, '这是静态回复')
    assert.deepEqual(plan.calls, [])
  }
})
