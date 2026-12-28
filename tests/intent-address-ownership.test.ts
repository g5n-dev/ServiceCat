import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Intent, Session, TurnCaseInfo } from '../shared.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn, type Plan } from '../server/intent.ts'
import { evaluateSandbox } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { addressConflict, resolveResume, reusePendingWrite, turnContext } from '../server/turnResume.ts'

const one = 'SC20260518'
const two = 'SC20260519'
const a = '上海市金星路8号'
const b = '北京市朝阳路19号'
const c = '浙江省杭州市新兴路16号'
const change = (address: string, order = one) => '修改收货地址为' + address + ' ' + order
const update = 'order.address'
const lookup = 'order.query'
const warehouse = 'warehouse.address'

// A query can both precede and follow the mutation. Keep the operation
// status separate from the aggregate intent status and the first step.
function fixture() {
  const state = structuredClone(seed(false))
  const agent = state.agents.find((agent) => agent.id === 'mia')!
  const flow = state.flows[0]
  agent.flowId = flow.id
  agent.capabilityIds.push(warehouse)
  state.capabilities.push({
    id: warehouse,
    name: '仓库改址',
    kind: 'http',
    url: 'http://127.0.0.1/orders/{{orderId}}/address',
    method: 'POST',
    risk: 'high',
    enabled: true,
    timeoutMs: 1000,
    description: '离线测试',
  })
  state.rules.find((rule) => rule.type === update)!.capabilityId = warehouse
  flow.nodes = [{ id: 'start', type: 'trigger', value: '*', label: '入口', x: 0, y: 0 }]
  flow.edges = []
  for (const [i, value] of [lookup, warehouse, lookup].entries()) {
    const id = 'step-' + i
    flow.edges.push({ id: 'edge-' + i, source: flow.nodes.at(-1)!.id, target: id })
    flow.nodes.push({ id, type: 'capability', label: id, value, x: 150 * (i + 1), y: 0 })
  }
  const session: Session = {
    id: 'offline',
    agentId: agent.id,
    name: '',
    channel: 'voice',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    intents: [],
  }
  state.sessions = [session]
  const history = new Map<string, string>()
  const statusOf = (_: Session, i: Intent, operation: string) =>
    operation === update ? history.get(i.id) : undefined
  function request(address: string, order = one) {
    const [plan] = planTurn(state, agent.id, change(address, order))
    assert.deepEqual(
      plan.calls.map((c) => c.id),
      [lookup, warehouse, lookup],
    )
    assert.equal(plan.intent.capabilityId, lookup)
    assert.deepEqual(plan.externalOrder, { id: warehouse, operation: update })
    assert.equal(plan.intent.entities.address, address)
    return plan
  }
  function push(text: string) {
    const id = 'm' + session.messages.length
    session.messages.push({ id, text, role: 'user', createdAt: session.messages.length })
    return id
  }
  function owner(address: string, status: string, order = one) {
    const { intent } = request(address, order)
    intent.messageId = push(change(address, order))
    intent.status = status === 'completed' ? 'partial' : status
    session.intents.push(intent)
    history.set(intent.id, status)
    return intent
  }
  function evaluate(address: string, order = one, allowed = true) {
    const plans = [request(address, order)]
    const info: TurnCaseInfo = {}
    const resume = resolveResume(session, turnContext(session), change(address, order), plans, statusOf)
    const reference = reusePendingWrite(session, plans, info, () => allowed, statusOf)
    return { plan: plans[0], reference, info, resume }
  }
  return { state, session, owner, evaluate, request, statusOf, push, history }
}

function blocked(plan: Plan) {
  assert.equal(plan.intent.status, 'blocked')
  assert.equal(plan.intent.reason, addressConflict)
  assert.deepEqual(plan.calls, [])
  assert.equal(plan.reply, undefined)
  assert.equal(plan.externalOrder, undefined)
}

test('同单待处理改址只能续接原地址，异址不得新建审批或借用原请求回执', () => {
  for (const status of [
    'created',
    'waiting_approval',
    'paused',
    'queued',
    'running',
    'verifying',
    'uncertain',
  ]) {
    const { owner, evaluate } = fixture()
    const earlier = owner(a, status)
    const conflict = evaluate(b)
    assert.equal(conflict.resume.kind, 'plan')
    assert.equal(conflict.reference, undefined)
    assert.equal(conflict.info.continuedFrom, undefined)
    blocked(conflict.plan)
    const same = evaluate(a)
    assert.equal(same.resume.kind, 'reuse')
    assert.equal(same.reference?.intent, earlier)
    assert.deepEqual(same.plan.calls, [])
    assert.deepEqual(same.info.continuedIntentIds, [earlier.id])
    assert.equal(evaluate(a, one, false).plan.intent.status, 'blocked')
    assert.equal(evaluate(b, two).plan.calls.length, 3)
  }
})

test('旧待核实优先于之后的成功回执，即使规则别名或接待焦点已经改变', () => {
  const { owner, evaluate, history } = fixture()
  const old = owner(a, 'uncertain')
  old.ruleId = 'old-route'
  old.type = 'delivery.change'
  old.contextClosed = true
  const last = owner(b, 'completed')
  blocked(evaluate(b).plan)
  blocked(evaluate(c).plan)
  assert.equal(evaluate(a).reference?.intent, old)
  history.set(old.id, 'cancelled')
  assert.equal(evaluate(b).reference?.intent, last)
  assert.equal(evaluate(a).plan.calls.length, 3)
})

test('两个历史改址均未核实则不选择任一笔，已完成两次则仅复用最近地址', () => {
  const { owner, evaluate, history } = fixture()
  const first = owner(a, 'uncertain')
  const last = owner(b, 'uncertain')
  for (const address of [a, b, c]) blocked(evaluate(address).plan)
  history.set(first.id, 'completed')
  blocked(evaluate(a).plan)
  assert.equal(evaluate(b).reference?.intent, last)
  history.set(last.id, 'completed')
  assert.equal(evaluate(b).reference?.intent, last)
  assert.equal(evaluate(a).plan.calls.length, 3)
})

test('改址冲突仅阻断该写入和依赖，独立的查询仍保留', () => {
  const { session, owner, request, statusOf } = fixture()
  owner(a, 'waiting_approval')
  const write = request(b)
  const read = planTurn(seed(false), 'mia', '查订单 ' + two)[0]
  const dependent = structuredClone(read)
  dependent.intent.parentIntentId = write.intent.id
  const plans = [write, dependent, read]
  reusePendingWrite(session, plans, {}, () => true, statusOf)
  blocked(plans[0])
  assert.equal(plans[1].intent.status, 'blocked')
  assert.deepEqual(plans[1].calls, [])
  assert.deepEqual(
    plans[2].calls.map((c) => c.id),
    [lookup],
  )
})

test('正式评估与批量沙盒都拒绝跨地址引用，明确撤回后允许新请求', () => {
  for (const cancel of [false, true]) {
    const { state, session, push } = fixture()
    push(change(a))
    if (cancel) push('不要再修改地址 ' + one)
    const text = change(b)
    const messageId = push(text)
    state.evaluations = [
      {
        id: 'sample',
        agentId: session.agentId,
        expected: update,
        text,
        origin: { kind: 'turn', sessionId: session.id, messageId },
      },
    ]
    const before = structuredClone(state)
    const [plan] = prepareEvaluations(state)(state.evaluations[0]).plan()
    const [row] = evaluateSandbox(state, {
      tools: { [warehouse]: { kind: 'success', result: { orderId: one, address: b, status: '地址已更新' } } },
    })
    assert.equal(row.passed, cancel)
    if (cancel) {
      assert.equal(plan.intent.entities.address, b)
      assert.equal(plan.calls.length, 3)
      assert.deepEqual(
        row.steps.map((s) => s.status),
        ['simulated'],
      )
    } else {
      blocked(plan)
      assert.equal(row.blockedReason, addressConflict)
      assert.deepEqual(row.steps, [])
    }
    assert.deepEqual(state, before)
  }
})
