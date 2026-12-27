import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Capability, Task } from '../shared.ts'
import { ToolError } from '../server/connections.ts'
import { flowError } from '../flowRules.ts'
import { planTurn } from '../server/intent.ts'
import {
  boundOperation,
  checkOrderResult,
  connectorWrite,
  orderBindingError,
  orderNotice,
} from '../server/orderConnector.ts'
import { evaluateSandbox } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { toolAnswer } from '../server/tasks.ts'
import { prepare } from '../server/tools.ts'

const orderId = 'SC20260518'
const other = 'SC20260519'
const refund = 'order.refund'
const query = 'order.query'
const external = 'warehouse.refund'
const gateway: Capability = {
  id: external,
  name: '测试履约',
  kind: 'http',
  url: 'http://127.0.0.1/orders/{{orderId}}/refund',
  method: 'POST',
  description: '仅校验本地模板',
  risk: 'high',
  enabled: true,
  timeoutMs: 1000,
}
const input = { orderId, intent: refund, text: '退款 ' + orderId }
const success = { orderId, success: true }
const receipt = { ...success, operation: refund, status: 'refunded' }
function fixture(steps: string[], template = '{{result}}', cap: Capability = gateway) {
  const state = structuredClone(seed(false))
  const agent = state.agents.find((a) => a.id === 'mia')!
  state.capabilities.push({ ...cap })
  agent.capabilityIds.push(cap.id)
  state.rules.find((r) => r.type === refund)!.capabilityId = cap.id
  const flow = state.flows[0]
  agent.flowId = flow.id
  flow.nodes = [{ id: 'start', label: '入口', type: 'trigger', value: '*', x: 0, y: 0 }]
  flow.edges = []
  for (const [i, value] of [...steps, template].entries()) {
    const id = 'node-' + i
    flow.edges.push({ id: 'edge-' + i, source: flow.nodes.at(-1)!.id, target: id })
    flow.nodes.push({
      id,
      label: id,
      type: i === steps.length ? 'reply' : 'capability',
      value,
      x: 120 * (i + 1),
      y: 0,
    })
  }
  assert.equal(flowError(flow), undefined)
  const plan = (text = input.text) => planTurn(state, agent.id, text)[0]
  const run = (result: unknown, text = input.text, expected = refund) => {
    state.evaluations = [{ id: 'sample', agentId: agent.id, text, expected }]
    const before = structuredClone(state)
    const rows = evaluateSandbox(state, { tools: { [cap.id]: { kind: 'success', result } } })
    assert.deepEqual(state, before)
    assert.equal(rows.length, 1)
    return rows[0]
  }
  return { state, plan, run }
}

test('变更语义绑定在能力与规则上，查询、禁用别名或只读接口不能取得写授权', () => {
  const { state, plan } = fixture([external])
  const { intent } = plan()
  assert.equal(connectorWrite(gateway, query), refund)
  assert.equal(connectorWrite({ ...gateway, id: 'shipment.lookup', method: 'GET' }, refund), undefined)
  assert.equal(connectorWrite({ ...gateway, kind: 'builtin' }, refund), undefined)
  assert.equal(boundOperation(state, gateway, intent), refund)
  assert.equal(orderBindingError(state, gateway, intent, refund), undefined)
  assert.match(orderBindingError(state, { ...gateway, method: 'GET' }, intent, refund)!, /只读/)
  const rule = {
    ...state.rules.find((r) => r.type === refund)!,
    id: 'alias',
    type: 'returns.credit',
    keywords: ['原路返款'],
  }
  state.rules.push(rule)
  const alias = { ...intent, type: rule.type, ruleId: rule.id }
  assert.equal(orderBindingError(state, gateway, alias, refund), undefined)
  rule.enabled = false
  assert.match(orderBindingError(state, gateway, alias, refund)!, /不一致/)
})

test('渲染后的路径、查询参数、对象及数组中的单号、动作、地址必须与原申请一致', () => {
  const base = 'http://127.0.0.1'
  const render = (path: string, body: unknown) =>
    prepare({ ...gateway, url: base + path, body: JSON.stringify(body) }, input)
  assert.equal(render('/orders/{{orderId}}/refund', {}).url.pathname, '/orders/' + orderId + '/refund')
  assert.equal(render('/refund?orderId={{orderId}}', {}).url.searchParams.get('orderId'), orderId)
  assert.deepEqual(render('/refund', { ref: '{{orderId}}' }).payload, { ref: orderId })
  for (const action of ['refund', refund, external])
    assert.doesNotThrow(() => render('/refund', { orderId, action }))
  for (const path of [
    '/orders/' + other + '/refund',
    '/refund?order_id=' + other,
    '/refund?orderId=' + orderId + '&orderId=' + other,
  ])
    assert.throws(() => render(path, { orderId }), /订单号/)
  for (const body of [
    {},
    { text: '{{text}}' },
    { text: '{{orderId}}' },
    { orderId: [orderId] },
    { orderId, nested: [{ orderNo: other }] },
    { orderId, data: { action: 'cancel' } },
    { orderId, action: ['cancel'] },
    { orderId, operation: 'query' },
    { orderId, intent: 'order.cancel' },
  ])
    assert.throws(() => render('/refund', body), ToolError, JSON.stringify(body))
  const address = { ...input, intent: 'order.address', address: '上海市静安区' }
  const change = (body: unknown) =>
    prepare(
      { ...gateway, id: 'warehouse.address', url: base + '/address', body: JSON.stringify(body) },
      address,
    )
  assert.doesNotThrow(() => change({ orderId, newAddress: '{{address}}' }))
  assert.throws(() => change({ orderId }), /地址/)
  assert.throws(() => change({ orderId, shipping_address: '杭州市西湖区' }), /地址/)
})

test('只接受单号、动作、终态一致的变更回执，区分明确失败和已派发待核实', () => {
  const uncertain = (e: unknown) => e instanceof ToolError && e.uncertain && !e.message.includes(other)
  for (const result of [
    true,
    [],
    [receipt],
    {},
    'ok',
    { orderId },
    { success: true },
    { status: 'refunded' },
    { ...success, orderId: null },
    { ...success, orderId: [orderId] },
    { ...success, order_id: other },
    { ...success, data: { result: { orderNo: other } } },
    { ...success, message: '订单 SC 20260519 已退款。' },
    { ...success, operation: 'cancel' },
    { ...success, intent: 'order.cancel' },
    { ...success, action: 'refund', data: { action: 'cancel' } },
    { ...success, status: 'cancelled' },
    { ...success, message: 'Your shipping address has been updated.' },
    { ...success, status: 'pending' },
    { ...success, status: '待处理' },
    { ...success, message: 'No refund was issued.' },
    { ...success, code: 500 },
    { ...success, data: { success: false } },
    { ...success, state: 'failed' },
    { ...success, text: '退款申请已提交，等待审核。' },
    { ...success, message: '该笔订单没有退款。' },
  ])
    assert.throws(() => checkOrderResult(gateway, input, result), uncertain, JSON.stringify(result))
  for (const status of [202, 204])
    assert.throws(() => checkOrderResult(gateway, input, receipt, status), uncertain)
  assert.throws(
    () => checkOrderResult(gateway, input, { orderId, success: false }),
    (e: unknown) => e instanceof ToolError && !e.uncertain,
  )
  const read = { ...gateway, id: 'warehouse.lookup', method: 'GET' as const }
  const readInput = { ...input, intent: query }
  const answer = { orderId, status: '已发货' }
  assert.deepEqual(checkOrderResult(read, readInput, answer), answer)
  assert.throws(
    () => checkOrderResult(read, readInput, { orderId: other }),
    (e: unknown) => e instanceof ToolError && !e.uncertain,
  )
})

test('变更结果只传递可核实的字段，重读已规范化回执不能更改结论', () => {
  for (const result of [
    receipt,
    { data: receipt },
    { success: true, data: { orderId, status: 'completed' } },
    { orderId, status: '已退款' },
    { ...success, message: 'Refunded.', trace: '仅提供方可见' },
  ]) {
    const checked = checkOrderResult(gateway, input, result)
    assert.deepEqual(checked, { ...success, operation: refund, message: assertMessage(checked) })
    assert.deepEqual(checkOrderResult(gateway, input, checked), checked)
  }
  function assertMessage(value: unknown) {
    assert.ok(value && typeof value === 'object' && 'message' in value && typeof value.message === 'string')
    assert.match(value.message, /SC20260518.*退款/)
    assert.doesNotMatch(value.message, /仅提供方可见|到账/)
    return value.message
  }
  for (const message of ['ok', '已提交'])
    assert.throws(
      () => checkOrderResult(gateway, input, { message }),
      (error: unknown) => error instanceof ToolError && error.uncertain,
    )
})

test('改址核对客户指定的新地址，撤单和改址回执独立于工具名且不泄露地址', () => {
  const cap = { ...gateway, id: 'fulfillment.execute', kind: 'mcp' as const, tool: 'execute' }
  const address = '上海市静安区'
  const update = { ...input, intent: 'order.address', address }
  const result = { orderId, status: '地址已更新', newAddress: address }
  const checked = checkOrderResult(cap, update, result, 200, 'order.address')
  assert.match(JSON.stringify(checked), /修改收货地址/)
  assert.ok(!JSON.stringify(checked).includes(address))
  assert.deepEqual(checkOrderResult(cap, update, checked, 200, 'order.address'), checked)
  assert.throws(
    () => checkOrderResult(cap, update, { ...result, newAddress: '杭州市西湖区' }, 200, 'order.address'),
    (e: unknown) => e instanceof ToolError && e.uncertain,
  )
  const cancel = { ...input, intent: 'order.cancel' }
  const cancelled = checkOrderResult(
    cap,
    cancel,
    [{ type: 'text', text: '订单 ' + orderId + ' 已取消。' }],
    200,
    'order.cancel',
  )
  assert.match(JSON.stringify(cancelled), /取消订单/)
  assert.deepEqual(checkOrderResult(cap, cancel, cancelled, 200, 'order.cancel'), cancelled)
  assert.throws(() => checkOrderResult(cap, cancel, receipt, 200, 'order.cancel'), /操作不匹配/)
})

test('无动作名称的能力按授权语义核实，自定义别名与沙盒沿用同一操作', () => {
  const cap = { ...gateway, id: 'warehouse.execute' }
  const alias = { ...input, intent: 'returns.credit', text: '原路返款 ' + orderId }
  const { state, plan, run } = fixture([cap.id], '{{result}}', cap)
  state.rules.push({
    ...state.rules.find((r) => r.type === refund)!,
    type: alias.intent,
    id: 'alias',
    keywords: ['原路返款'],
  })
  const result = plan(alias.text)
  assert.deepEqual(result.externalOrder, { id: cap.id, operation: refund })
  const expected = checkOrderResult(cap, alias, receipt, 201, refund)
  assert.deepEqual(expected, checkOrderResult(gateway, input, receipt))
  const good = run(receipt, alias.text, alias.intent)
  assert.equal(good.passed, true)
  assert.deepEqual(good.steps[0].result, expected)
  const wrong = { ...success, operation: 'cancel' }
  assert.throws(() => checkOrderResult(cap, alias, wrong, 200, refund), /操作不匹配/)
  assert.equal(run(wrong, alias.text, alias.intent).passed, false)
  assert.throws(() => prepare({ ...cap, body: JSON.stringify({ orderId: other }) }, alias, refund), /订单号/)
})

test('退款流程中的查询节点保留查询回执，不因主意图而变成退款', () => {
  const lookup = { ...gateway, id: 'warehouse.lookup', url: 'http://127.0.0.1/orders/{{orderId}}' }
  const answer = { orderId, status: 'shipped', message: '订单已发货。' }
  assert.deepEqual(checkOrderResult(lookup, input, answer, 200, null), answer)
  const conflict = { ...answer, status: 'pending' }
  assert.throws(() => checkOrderResult(lookup, input, conflict, 200, null), ToolError)
  assert.throws(() => checkOrderResult(lookup, input, receipt, 200, null), ToolError)
  const { state, plan } = fixture([lookup.id, external])
  state.capabilities.push(lookup)
  state.agents.find((a) => a.id === 'mia')!.capabilityIds.push(lookup.id)
  assert.deepEqual(plan().externalOrder, { id: external, operation: refund })
  state.evaluations = [{ id: 'one', text: input.text, agentId: 'mia', expected: refund }]
  const run = (response: unknown) =>
    evaluateSandbox(state, {
      tools: {
        [external]: { kind: 'success', result: receipt },
        [lookup.id]: { kind: 'success', result: response },
      },
    })[0]
  const good = run(answer)
  assert.equal(good.passed, true)
  assert.deepEqual(
    good.steps.map((s) => s.result),
    [answer, checkOrderResult(gateway, input, receipt)],
  )
  for (const invalid of [{ ...answer, orderId: other }, conflict, { orderId, message: '已为您退款。' }]) {
    const stopped = run(invalid)
    assert.equal(stopped.passed, false)
    assert.deepEqual(
      stopped.steps.map((s) => [s.capabilityId, s.status]),
      [[lookup.id, 'failed']],
    )
  }
})

test('DSL 顺序不能绕开同一操作去重，预览与沙盒共同阻止错派且不模拟被拒步骤', () => {
  for (const [steps, text, expected] of [
    [[external, external], input.text, refund],
    [[external, query, external], input.text, refund],
    [[refund, external], input.text, refund],
    [[external, refund], input.text, refund],
    [[external], '查订单 ' + orderId, query],
    [[query, external], '取消订单 ' + orderId, 'order.cancel'],
  ] as const) {
    const { plan, run } = fixture([...steps])
    const result = plan(text)
    assert.equal(result.intent.status, 'blocked', steps.join())
    assert.equal(result.externalOrder, undefined)
    assert.deepEqual(result.calls, [])
    const row = run(receipt, text, expected)
    assert.equal(row.actual, expected)
    assert.equal(row.passed, false)
    assert.equal(row.blockedReason, result.intent.reason)
    assert.deepEqual(row.steps, [])
  }
})

test('合法查询与退款顺序均传递规范回执，错误的单号、动作或请求体在沙盒内失败', () => {
  for (const steps of [[external], [query, external], [external, query]]) {
    const { plan, run } = fixture(steps, '退款结果：{{result}}')
    const result = plan()
    assert.deepEqual(
      result.calls.map((c) => c.id),
      steps,
    )
    assert.deepEqual(result.externalOrder, { id: external, operation: refund })
    assert.equal(result.calls.find((c) => c.id === external)?.approval, true)
    assert.equal(result.replyStep ?? steps.length - 1, steps.indexOf(external))
    const good = run(receipt)
    assert.equal(good.passed, true)
    assert.deepEqual(good.steps, [
      { capabilityId: external, status: 'simulated', result: checkOrderResult(gateway, input, receipt) },
    ])
    for (const invalid of [
      { ...receipt, orderId: other },
      { ...receipt, status: 'pending' },
      { ...receipt, action: 'cancel' },
    ]) {
      const bad = run(invalid)
      assert.equal(bad.passed, false)
      assert.deepEqual(
        bad.steps.map((s) => s.status),
        ['failed'],
      )
      assert.ok(!JSON.stringify(bad).includes(other))
    }
  }
  const { plan, run } = fixture([external], '资金已到账。', {
    ...gateway,
    body: JSON.stringify({ orderId: other }),
  })
  assert.equal(plan().replyPolicy, 'receipt')
  assert.equal(plan().reply, undefined)
  assert.equal(run(receipt).steps[0].status, 'failed')
})

test('待核实和人工核实回执指明原单及操作，不渲染旧的成功模板或内部备注', () => {
  const job: Task = {
    id: 'job',
    sessionId: 's',
    intentId: 'i',
    capabilityId: external,
    status: 'uncertain',
    createdAt: 0,
    updatedAt: 1,
    attempts: 1,
    input,
    orderOperation: refund,
    template: '款项已到账。',
  }
  assert.match(orderNotice(job)!, /SC20260518.*退款.*核实/)
  assert.equal(toolAnswer(job), orderNotice(job))
  for (const outcome of ['executed', 'not_executed'] as const) {
    job.reconciliation = { outcome, reviewer: 'admin', reviewedAt: 1, note: '内部凭证', reason: '内部调查' }
    assert.match(toolAnswer(job), outcome === 'executed' ? /退款已执行/ : /退款未执行/)
    assert.doesNotMatch(toolAnswer(job), /已到账|内部/)
  }
})
