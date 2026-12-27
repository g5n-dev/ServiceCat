import assert from 'node:assert/strict'
import { test } from 'node:test'
import { conditionError, flowError } from '../flowRules.ts'
import { planPreview, planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

test('意图比较、原话关键词和实体有独立语义，客户引用意图标识不能选中写分支', () => {
  const state = seed(false)
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  const choice = flow.nodes.find((n) => n.type === 'condition')!
  Object.assign(
    flow.nodes.find((n) => n.id === 'check')!,
    { type: 'capability', value: 'order.cancel' },
  )
  const text = '查订单 SC20260519，备注 order.cancel，标记 code=x'
  for (const [expr, branch] of [
    ['order.cancel', 'no'],
    ['intent = order.cancel', 'no'],
    ['text=order.cancel', 'yes'],
    ['text=code=x', 'yes'],
    ['备注', 'yes'],
    ['risk=low', 'yes'],
    ['orderId=SC20260519', 'yes'],
    ['shipping_status=not_shipped', 'no'],
    ['order_time=yesterday', 'no'],
  ]) {
    choice.value = expr
    const {
      traces: [trace],
      intent,
    } = planPreview(state, 'mia', text)
    assert.equal(intent.type, 'order.query')
    assert.equal(trace.intentId, intent.id)
    assert.equal(trace.conditions[0].branch, branch, expr)
    assert.deepEqual(
      trace.calls.map((c) => c.id),
      branch === 'yes' ? [] : ['order.query'],
    )
    if (branch === 'yes') {
      assert.equal(intent.status, 'blocked')
      assert.match(intent.reason!, /订单操作与识别意图不一致/)
    }
  }
  choice.value = 'order.cancel'
  const positive = planPreview(state, 'mia', '取消订单 SC20260519')
  assert.equal(positive.traces[0].conditions[0].branch, 'yes')
  choice.value = 'risk=emergency'
  const [invalid] = planTurn(state, 'mia', text)
  assert.equal(invalid.intent.status, 'blocked')
  assert.deepEqual(invalid.calls, [])
  assert.equal(state.tasks.length, 0)
})

test('多单查单按各自原话选择条件和工具入参，保留完整消息用于追溯', async (t) => {
  const { admin, guest, store } = await environment(t)
  const flow = structuredClone(store.state.flows[0])
  flow.nodes.find((n) => n.type === 'condition')!.value = 'text=加急'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...store.state.agents[0], flowId: flow.id })
  const clauses = ['加急查订单 SC20260518', '查订单 SC20260519']
  const text = clauses.join('，')
  const preview: ReturnType<typeof planPreview> = await admin.call('/preview', { agentId: 'mia', text })
  assert.deepEqual(
    preview.traces.map((trace) => trace.conditions[0]?.branch),
    ['yes', 'no'],
  )
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text })
  assert.equal(store.getSession(id)!.messages.find((m) => m.role === 'user')!.text, text)
  const jobs = store.state.tasks.toSorted((a, b) =>
    String(a.input.orderId).localeCompare(String(b.input.orderId)),
  )
  assert.deepEqual(
    jobs.map((job) => [job.input.orderId, job.input.text, job.approval]),
    [
      ['SC20260518', clauses[0], true],
      ['SC20260519', clauses[1], false],
    ],
  )
})

test('保存与调试采用同一套字段、分支与意图引用检查，无效请求不产生配置变更', async (t) => {
  const { admin, store } = await environment(t)
  const state = store.state
  const original = structuredClone(state.flows)
  const flow = structuredClone(original[0])
  const choice = flow.nodes.find((n) => n.type === 'condition')!
  const rejects = async () => {
    const expected = flowError(flow, state.rules)
    assert.ok(expected)
    const debug = await admin.call('/preview', { text: '查订单 SC20260518', agentId: 'mia', flow }, 400)
    const save = await admin.call('/flows', flow, 400)
    assert.equal(debug.error, expected)
    assert.equal(save.error, expected)
    assert.deepEqual(state.flows, original)
  }
  for (const expr of [
    'risk=bad',
    'risk>',
    'risk==low',
    'riks=high',
    'intent=',
    'order.canel',
    'intent=none',
    'shipping_status=sent',
    'order_time=today',
    '__proto__=ok',
  ]) {
    assert.ok(conditionError(expr, state.rules), expr)
    choice.value = expr
    await rejects()
  }
  choice.value = 'risk=high'
  flow.edges[0].branch = 'yes'
  await rejects()
  delete flow.edges[0].branch
  flow.nodes[0].value = 'unknown.intent'
  await rejects()
  flow.nodes[0].value = ' order.query '
  await admin.call('/flows', flow)
  await admin.call('/rules/order.query', undefined, 400, 'DELETE')
  const rule = { ...state.rules[0], type: 'support', id: 'support' }
  choice.value = 'support'
  await admin.call('/flows', flow)
  await admin.call('/rules', rule, 400)
  choice.value = 'text=support'
  await admin.call('/flows', flow)
  await admin.call('/rules', rule)
  choice.value = 'intent=support'
  await admin.call('/flows', flow)
  await admin.call('/rules', { ...rule, type: 'renamed' }, 400)
  await admin.call('/rules/support', undefined, 400, 'DELETE')
  assert.equal(state.tasks.length, 0)
})

test('相同出入节点按真实分支留痕，预览与多意图实跑在重启后可逐一对齐', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const flow = structuredClone(env.store.state.flows[0])
  flow.nodes = flow.nodes.filter((n) => n.id !== 'check')
  flow.edges = flow.edges.filter((e) => e.source !== 'check')
  flow.edges.find((e) => e.branch === 'yes')!.target = 'call'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const text = '查订单 SC20260519，取消订单 SC20260519'
  const result: ReturnType<typeof planPreview> = await admin.call('/preview', { agentId: 'mia', text, flow })
  assert.deepEqual(
    result.traces.map((p) => p.edgeIds),
    [
      ['e1', 'e2', 'e5'],
      ['e1', 'e3', 'e5'],
    ],
  )
  assert.deepEqual(
    result.steps,
    result.traces.flatMap((p) => p.steps),
  )
  assert.equal(env.store.state.tasks.length, 0)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text })
  await env.reopenWorkspace()
  const { state } = env.store
  const intents = env.store.getSession(id)!.intents
  assert.equal(intents.length, 2)
  for (const [index, i] of intents.entries()) {
    const trace = result.traces[index]
    const event = state.events.find((e) => e.intentId === i.id && e.type === 'policy.evaluated')!
    assert.equal(i.type, result.intents[index].type)
    assert.equal(event.data.flowId, flow.id)
    assert.deepEqual(event.data.nodeIds, trace.nodeIds)
    assert.deepEqual(event.data.edgeIds, trace.edgeIds)
    assert.deepEqual(
      event.data.branches,
      trace.conditions.map(({ nodeId, branch }) => ({ nodeId, branch })),
    )
    assert.deepEqual(
      state.tasks.filter((j) => j.intentId === i.id).map((j) => [j.capabilityId, j.approval]),
      trace.calls.map((c) => [c.id, c.approval]),
    )
  }
})

test('通配流程不能在停止或附和时虚构计划调用，风险判断显示条件当时的值', async (t) => {
  const env = await environment(t)
  const { admin, store, guest } = env
  const flow = structuredClone(store.state.flows[0])
  flow.nodes.find((n) => n.type === 'condition')!.value = 'risk=high'
  flow.nodes.find((n) => n.id === 'call')!.value = 'order.refund'
  const preview = (text: string): Promise<ReturnType<typeof planPreview>> =>
    admin.call('/preview', { text, agentId: 'mia', flow })
  for (const text of ['嗯', '停止', '停一下', '不用了']) {
    const { intent, traces } = await preview(text)
    assert.equal(intent.status, 'unknown', text)
    assert.deepEqual(traces[0].nodeIds, [])
    assert.deepEqual(traces[0].calls, [])
  }
  const result = await preview('查订单 SC20260519')
  assert.equal(result.intent.risk, 'high')
  assert.deepEqual(result.traces[0].conditions, [
    { nodeId: 'if', expression: 'risk=high', branch: 'no', evaluatedRisk: 'low' },
  ])
  assert.equal(result.intent.status, 'blocked')
  assert.match(result.intent.reason!, /订单操作与识别意图不一致/)
  assert.deepEqual(result.traces[0].calls, [])
  const approved = await preview('退款 SC20260519')
  assert.deepEqual(approved.traces[0].calls, [{ id: 'order.refund', approval: true, waitMs: 0 }])
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...store.state.agents[0], flowId: flow.id })
  const { id } = await guest.call('/sessions', {}, 201)
  const say = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  for (const text of ['嗯', '停止', '停一下', '不用了']) await say(text)
  assert.equal(store.state.tasks.length, 0)
  await say('查订单 SC20260519')
  assert.equal(store.state.tasks.length, 0)
  const blocked = store.state.sessions[0].intents.at(-1)!
  assert.equal(blocked.status, 'blocked')
  await say('退款 SC20260519')
  await env.reopenWorkspace()
  const { state } = env.store
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  const event = state.events.find((e) => e.type === 'policy.evaluated' && e.intentId === blocked.id)!
  assert.equal(event.data.risk, 'high')
  assert.deepEqual(event.data.branches, [{ nodeId: 'if', branch: 'no', evaluatedRisk: 'low' }])
})
