import { fixture, good, capabilityId } from './connectorFixture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { evaluateSandbox, evaluateSandboxAsync } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import type { Evaluation, State } from '../shared.ts'

const a = 'SC20260518'
const b = 'SC20260519'
const order = '查订单 ' + a
const question = '会员青栀积分'

function build() {
  const state = structuredClone(seed(false))
  state.evaluations = []
  state.sessions = []
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  function add(texts: string[], expected = 'order.query'): Evaluation {
    const id = 'case-' + state.sessions.length
    const messages = texts.map((text, i) => ({
      id: id + '/' + i,
      text,
      role: 'user' as const,
      createdAt: i,
    }))
    state.sessions.push({
      id,
      name: '',
      status: 'active',
      agentId: 'mia',
      channel: 'chat',
      messages,
      intents: [],
      createdAt: 0,
      updatedAt: 1,
    })
    const anchor = messages.at(-1)!
    const sample: Evaluation = {
      id,
      agentId: 'mia',
      text: anchor.text,
      expected,
      origin: { kind: 'turn', sessionId: id, messageId: anchor.id },
    }
    state.evaluations.push(sample)
    return sample
  }
  return { state, flow, add }
}

function countEdges(flow: State['flows'][number]) {
  const edges = flow.edges
  let reads = 0
  Object.defineProperty(flow, 'edges', {
    get: () => {
      reads++
      return edges
    },
  })
  return () => reads
}

test('一条同步前文只建一次 DSL 索引，每条输入仍计算独立分支，跨策略或再次执行必须重建', () => {
  const { state, flow, add } = build()
  const row = add([...Array<string>(38).fill('营业时间'), '取消订单', '查物流 ' + b, a], 'order.cancel')
  const prepared = prepareEvaluations(state)(row)
  const reads = countEdges(flow)
  const [first] = prepared.plan()
  assert.equal(first.intent.type, 'order.cancel')
  assert.deepEqual(first.nodeIds, ['start', 'if', 'check', 'call', 'reply'])
  assert.equal(first.conditions?.[0].branch, 'yes')
  assert.equal(reads(), 1)
  flow.nodes[1] = { ...flow.nodes[1], value: 'order.refund' }
  const [again] = prepared.plan()
  assert.deepEqual(again.nodeIds, ['start', 'if', 'call', 'reply'])
  assert.equal(again.conditions?.[0].branch, 'no')
  assert.equal(again.calls[0].approval, true)
  assert.notEqual(again.intent.id, first.intent.id)
  assert.equal(reads(), 2)
  const candidate = structuredClone(state)
  candidate.agents[0].enabled = false
  assert.equal(prepared.plan(candidate)[0].intent.status, 'blocked')
  assert.equal(prepared.plan()[0].intent.type, 'order.cancel')
})

test('同步知识回调替换同一流程的边后，只沿新入口执行，不能复用旧的免审分支', () => {
  const { state, flow, add } = build()
  const row = add([order, question, order])
  const edges = flow.edges
  const reads = countEdges(flow)
  let changes = 0
  const prepared = prepareEvaluations(state, () => {
    changes++
    const n = edges.findIndex((edge) => edge.id === 'e3')
    edges[n] = { ...edges[n], target: 'check' }
    return []
  })(row)
  const [last] = prepared.plan()
  assert.equal(changes, 1)
  assert.equal(last.calls[0].approval, true)
  assert.deepEqual(last.edgeIds, ['e1', 'e3', 'e4', 'e5'])
  assert.equal(reads(), 2)
})

test('知识回调整体替换中断策略，同文在下一轮转成停止，不能延用旧授权', () => {
  const { state, add } = build()
  const row = add([order, question, order])
  let changed = false
  const prepared = prepareEvaluations(state, () => {
    changed = true
    state.interruption = { ...state.interruption, stops: [...state.interruption.stops, order] }
    return []
  })(row)
  const [last] = prepared.plan()
  assert.equal(changed, true)
  assert.equal(last.intent.type, 'unknown')
  assert.match(last.intent.reason!, /停止/)
  assert.deepEqual(last.calls, [])
})

test('同一批精确原文可重用字面信息，规则改词、权限、补号、条件和返回对象保持独立', () => {
  const { state, add } = build()
  const alias = '登记蓝莓'
  const query = state.rules.find((r) => r.type === 'order.query')!
  const refund = state.rules.find((r) => r.type === 'order.refund')!
  query.keywords.push(alias)
  const item = add([alias + ' ' + a])
  const bindings = [
    [add(['如果未发货才退款', a]), 'order.refund', 'not_shipped'],
    [add(['取消订单', a]), 'order.cancel', undefined],
    [add(['营业时间', a]), 'order.query', undefined],
  ] as const
  const prepare = prepareEvaluations(state)
  const original = prepare(item)
  const [read] = original.plan()
  assert.equal(read.intent.type, 'order.query')
  read.intent.entities.orderId = b
  read.calls.length = 0
  query.keywords[query.keywords.length - 1] = '登记芒果'
  refund.keywords.push(alias)
  const [write] = original.plan()
  assert.equal(write.intent.type, 'order.refund')
  assert.equal(write.intent.entities.orderId, a)
  assert.equal(write.calls[0].approval, true)
  const agent = state.agents[0]
  agent.capabilityIds = agent.capabilityIds.filter((id) => id !== 'order.refund')
  assert.equal(original.plan()[0].intent.status, 'blocked')
  agent.capabilityIds.push('order.refund')
  for (const [row, type, condition] of bindings) {
    const sample = prepare(row)
    const [p] = sample.plan()
    assert.deepEqual(
      [p.intent.type, p.intent.entities.orderId, p.intent.entities.shipping_status],
      [type, a, condition],
    )
    assert.notEqual(p.intent.id, sample.plan()[0].intent.id)
  }
})

test('超过词法复用上限、超长话术、修正和异步检查点不改变样本结果，也不产生任务', async () => {
  const { state, add } = build()
  for (let i = 0; i < 150; i++) add(['查订单 SC' + (20300000 + i)])
  add(['我想查一下' + ' '.repeat(550) + '订单 ' + a])
  add(['不要退款 ' + a + '，改查物流 ' + b], 'logistics.query')
  add(['申请退款', '请查询 ' + a + ' 和 ' + b + ' 的改址进度', a])
  add(['如果未发货才退款', '查物流 ' + b, a], 'order.refund')
  add([order])
  const original = structuredClone(state)
  const expected = evaluateSandbox(state, { tools: {} })
  let checks = 0
  const actual = await evaluateSandboxAsync(
    state,
    { tools: {} },
    undefined,
    new AbortController().signal,
    () => {
      checks++
      return Promise.resolve()
    },
  )
  assert.equal(checks, state.evaluations.length)
  assert.deepEqual(
    actual.map(({ at: _, ...row }) => row),
    expected.map(({ at: _, ...row }) => row),
  )
  assert.deepEqual(
    actual.filter((row) => !row.passed).map((row) => [row.text, row.actual]),
    [],
  )
  assert.deepEqual(state, original)
})

test('带审批分支的仓库退款在重启后按当时授权派发，回放与历史查询不能借用另一笔的授权或结果', async (t) => {
  const { env, admin, guest, response, traffic, open } = await fixture(t)
  const state = env.store.state
  const flow = structuredClone(state.flows[0])
  flow.nodes.find((n) => n.id === 'if')!.value = 'intent=order.refund'
  await admin.call('/flows', flow)
  const agent = { ...state.agents[0], flowId: flow.id }
  await admin.call('/agents', agent)
  response.body = good
  const { id, send, approve, session, current } = await open()
  await send('办理返款 ' + a)
  const first = current().id
  await send('撤回办理返款 ' + a)
  await send('申请退款 ' + a)
  const second = current().id
  assert.notEqual(second, first)
  await admin.call('/rules/alias-credit', undefined, 200, 'DELETE')
  await send('撤回第一笔退款 ' + a)
  assert.equal(current().status, 'waiting_approval')
  await send('第二笔退款 ' + a + ' 处理了吗？')
  const read = session().intents.at(-1)!
  assert.equal(read.inquiryTaskId, second)
  const anchor = session().messages.findLast((m) => m.role === 'user')!
  const snapshot = structuredClone(env.store.state.tasks)
  const branch = await admin.call('/evaluations/branch', {
    sessionId: id,
    messageId: anchor.id,
    inputs: [anchor.text],
    sandbox: { tools: {} },
  })
  assert.equal(branch.original.intents[0].type, 'order.query')
  assert.deepEqual(branch.original, branch.branch[0])
  assert.deepEqual(env.store.state.tasks, snapshot)
  await admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((id) => id !== capabilityId),
  })
  await env.reopenWorkspace()
  const denied = await approve()
  assert.deepEqual([denied.id, denied.status, denied.attempts], [second, 'failed', 0])
  assert.equal(traffic.length, 0)
  await admin.call('/agents', agent)
  await send('申请退款 ' + a)
  const third = current().id
  assert.notEqual(third, second)
  const done = await approve()
  assert.deepEqual([done.id, done.status, done.attempts], [third, 'completed', 1])
  await env.reopenWorkspace()
  for (const [n, taskId] of [
    [2, second],
    [3, third],
  ] as const) {
    await send('第' + n + '笔退款 ' + a + ' 处理了吗？')
    assert.equal(session().intents.at(-1)!.inquiryTaskId, taskId)
    await send('再说一遍')
    assert.equal(session().intents.at(-1)!.inquiryTaskId, taskId)
  }
  assert.deepEqual(
    traffic.map((r) => [r.key, r.body.orderId]),
    [[third, a]],
  )
  const customer = JSON.stringify((await guest.call('/state')).sessions)
  assert.doesNotMatch(customer, /aliasTerms|orderAttempt|inquiryTaskId|inquiryRuleId/)
  for (const key of [first, second, third]) assert.ok(!customer.includes(key))
})
