import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'
import { planTurn, previewPlans } from '../server/intent.ts'
import { toolAnswer } from '../server/tasks.ts'
import { unverifiedOrderReply, unverifiedQueryReply } from '../server/orderReply.ts'
import { evaluateSandbox } from '../server/sandbox.ts'

const id = 'SC20260518',
  query = '查订单 ' + id,
  refund = '退款 ' + id
function flowFor(route: string[], value: string, type: 'reply' | 'model' | 'handoff' = 'reply') {
  const state = seed(false)
  const flow = state.flows[0]
  const [start, , , call, reply] = flow.nodes
  flow.nodes = [
    start,
    ...route.map((value, i) => ({ ...call, id: 'step' + i, value })),
    { ...reply, type, value },
  ]
  flow.edges = flow.nodes
    .slice(1)
    .map((node, i) => ({ id: 'edge' + i, source: flow.nodes[i].id, target: node.id }))
  state.agents[0].flowId = flow.id
  return state
}

test('调试、重演与实际路径明确区分查单、无调用、审批和人工转接', () => {
  for (const [text, path, type, expected] of [
    [query, [], 'reply', 'clarify'],
    ['查物流 ' + id, [], 'reply', 'clarify'],
    [refund, [], 'model', 'clarify'],
    [query, [], 'model', 'guard'],
    [query, ['order.query'], 'reply', 'receipt'],
    [refund, ['order.query'], 'reply', 'receipt'],
    [refund, ['order.refund'], 'reply', 'receipt'],
    [refund, [], 'handoff', 'handoff'],
  ] as const) {
    const state = flowFor([...path], 'Your order has been delivered.', type)
    const plans = planTurn(state, 'mia', text)
    const {
      intent,
      traces: [trace],
    } = previewPlans(plans)
    assert.equal(trace.replyPolicy, expected)
    assert.equal(trace.replyNodeId, 'reply')
    assert.deepEqual(
      trace.calls.map((c) => c.id),
      path,
    )
    if (expected === 'clarify')
      assert.equal(intent.reason, text === refund ? unverifiedOrderReply : unverifiedQueryReply)
    if (expected === 'handoff') assert.equal(plans[0].handoff, '已转交人工客服。')
    assert.equal(plans[0].reply, undefined)
    assert.equal(state.tasks.length, 0)
  }
})

test('中英文中性语句原样保留，限定操作的标题只跟真实变更步骤', () => {
  for (const [template, steps, step] of [
    ['您好，这是您的订单信息：{{result}}', ['order.query'], undefined],
    ['Your order status is as follows: {{result}}', ['order.query'], undefined],
    ['以下是查询结果。{{result}} 如需退款，请先确认发货条件。', ['order.query'], undefined],
    ['订单 {{orderId}} 的退款结果为：{{result}}', ['order.refund', 'order.query'], 0],
    ['Here is your refund result: {{result}}', ['order.refund', 'order.query'], 0],
    ['Thank you for your patience. {{result}}', ['order.query', 'order.refund'], undefined],
    ['请先核对订单号。', [], undefined],
    ['Could you please confirm your order number?', [], undefined],
  ] as const) {
    const [plan] = planTurn(flowFor([...steps], template), 'mia', refund)
    assert.equal(plan.reply, template)
    assert.equal(plan.replyStep, step)
    assert.equal(plan.replyPolicy, undefined)
  }
  for (const template of [
    '已收到 {{orderId}} 的查询。',
    'We received your inquiry about order {{orderId}}.',
  ]) {
    const state = flowFor([], template)
    assert.equal(planTurn(state, 'mia', query)[0].reply, template)
    assert.equal(planTurn(state, 'mia', refund)[0].replyPolicy, 'clarify')
    const claim = flowFor([], template + '已签收。')
    assert.equal(planTurn(claim, 'mia', query)[0].replyPolicy, 'clarify')
  }
  for (const template of [
    '已核对 {{orderId}}',
    '{{result}} 退款已经到账。',
    '您的退款结果：{{result}}',
    '{{result}}{{result}}',
    '{{text}} {{result}}',
  ]) {
    const [plan] = planTurn(flowFor(['order.query'], template), 'mia', query)
    assert.equal(plan.replyPolicy, 'receipt', template)
  }
})

test('无查单凭据的模型输出先完整校验，模拟与流式路径不泄露半句，普通聊天仍流式回复', async (t) => {
  const state = flowFor([], '回答问题', 'model')
  const session: Session = {
    id: 's',
    agentId: 'mia',
    channel: 'chat',
    name: '访客',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 0,
    updatedAt: 0,
  }
  state.sessions.push(session)
  state.models.push({
    id: 'test',
    kind: 'chat',
    model: 'local',
    name: '本地模拟',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1',
    active: true,
    hasKey: false,
    maxTokens: 64,
    timeoutMs: 5000,
    stream: true,
  })
  const tokens: string[] = []
  let generated = ''
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt() {
      throw Error('不应解密')
    },
    stream(_s, _id, value) {
      tokens.push(value)
    },
    async generate({ onToken }) {
      onToken(generated.slice(0, 4), 'stream')
      onToken(generated.slice(4), 'stream')
      return { text: generated, inputTokens: 1, outputTokens: 1 }
    },
  })
  t.after(() => runtime.close())
  state.evaluations = [{ id: 'q', agentId: 'mia', expected: 'order.query', text: query }]
  for (const [input, expected] of [
    ['您好，您的订单已退款。', unverifiedQueryReply],
    ['Please confirm your order number.', 'Please confirm your order number.'],
    ['订单已送达。', unverifiedQueryReply],
    ['请提供完整订单号。', '请提供完整订单号。'],
  ]) {
    generated = input
    await runtime.send(session.id, query)
    assert.equal(session.messages.at(-1)?.text, expected)
    assert.equal(evaluateSandbox(state, { model: input, tools: {} })[0].steps[0].result, expected)
    assert.deepEqual(tokens, [])
  }
  generated = '这是普通问候'
  await runtime.send(session.id, '今天聊点什么')
  assert.ok(tokens.includes(generated))
  assert.equal(state.tasks.length, 0)
})

test('先退后查的操作标题在退款步骤交付，不能被末查替换', async (t) => {
  const state = flowFor(['order.refund', 'order.query'], '您的退款结果：{{result}}')
  const session: Session = {
    id: 's',
    agentId: 'mia',
    channel: 'chat',
    name: '访客',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 0,
    updatedAt: 0,
  }
  state.sessions.push(session)
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt() {
      throw Error('不解密')
    },
    async generate() {
      throw Error('不应生成')
    },
  })
  t.after(() => runtime.close())
  await runtime.send(session.id, refund)
  const [tail, first] = state.tasks
  await runtime.task(first.id, 'approve')
  assert.match(toolAnswer(first), /^您的退款结果：订单 SC20260518 已退款/)
  await runtime.task(tail.id, 'cancel')
  await runtime.send(session.id, refund)
  assert.match(session.messages.at(-1)!.text, /^您的退款结果：订单 SC20260518 已退款/)
  assert.equal(state.tasks.length, 2)
})

test('审批和转接默认话术不能提前宣布订单结果，合法配置原样生效', async () => {
  const { responseText } = await import('../server/phrases.ts')
  const { phraseDefaults } = await import('../quality.ts')
  const agent = seed(false).agents[0]
  const session = { name: '访客' }
  const reason = '仍在等待人工审批'
  agent.phrases = {
    ...phraseDefaults,
    approval: '订单已退款。{reason}',
    handoff: '您的订单已退款，正在转人工。',
  }
  assert.equal(responseText(agent, session, 'approval', reason, '退款'), '退款 · ' + reason)
  assert.equal(responseText(agent, session, 'handoff'), phraseDefaults.handoff)
  agent.phrases.handoff = 'Your order has shipped. Connecting you to an agent.'
  assert.equal(responseText(agent, session, 'handoff'), phraseDefaults.handoff)
  agent.phrases.approval = '已收到 {service}。{reason}'
  assert.equal(responseText(agent, session, 'approval', reason, '退款'), '已收到 退款。' + reason)
})
