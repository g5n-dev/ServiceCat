import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { unavailableInquiry } from '../server/receiptInquiry.ts'
import { fixture, orderId as a, other as b, capabilityId, note } from './connectorFixture.ts'

const refund = 'order.refund'
const query = 'order.query'
const status = (id: string) => '退款 ' + id + ' 的审核状态'

async function scope(t: TestContext) {
  const ctx = await fixture(t)
  const user = await ctx.open()
  const last = () => user.session().intents.at(-1)!
  const answer = () => user.session().messages.at(-1)!
  const ask = async (value: string) => {
    await user.send(value)
    return answer().text
  }
  const perform = async () => {
    await user.send()
    const task = await user.approve()
    assert.equal(task.status, 'uncertain')
    await ctx.admin.call(user.path() + '/reconcile', user.review())
    return task
  }
  const revoke = async (id: string) => {
    const agent = ctx.env.store.state.agents[0]
    await ctx.admin.call('/agents', { ...agent, capabilityIds: agent.capabilityIds.filter((v) => v !== id) })
  }
  return { ...ctx, ...user, answer, ask, last, perform, revoke }
}

test('无操作记录只报告本次会话的检索结果，不生成查单任务、物流卡或模型答案', async (t) => {
  const { ask, last, answer, jobs, traffic, admin, id, session } = await scope(t)
  for (const [operation, questions] of [
    [
      refund,
      [
        status(b),
        '订单 ' + b + ' 的退款申请还在审核中吗？',
        '我之前申请了订单 ' + b + ' 的退款',
        '我的退款 ' + b + ' 批下来了吗？',
        '我想查一下退款 ' + b,
        '退款 ' + b + ' 什么时候到',
        '退款申请 ' + b + ' 还要等几天？',
        '当时我有提过 ' + b + ' 的退款申请吗？',
        'Are you still processing my refund for ' + b + '?',
        'Can you see the refund I requested on ' + b + '?',
      ],
    ],
    [
      'order.cancel',
      [
        b + ' 的取消订单申请是否受理',
        '订单 ' + b + ' 之前的取消申请有没有生效',
        'Was order ' + b + ' cancelled?',
      ],
    ],
    [
      'order.address',
      [
        b + ' 改址进度',
        '我提交了改地址申请，订单 ' + b + ' 有消息吗？',
        'Did you update the shipping address for ' + b + '?',
      ],
    ],
  ] as const) {
    for (const text of questions) {
      const reply = await ask(text)
      assert.match(reply, /本次会话中没有找到订单 SC20260519/, text)
      assert.doesNotMatch(reply, /已发货|包裹|已执行|已退款|未执行|物流/)
      assert.equal(answer().card, undefined)
      const i = last()
      assert.deepEqual(
        [i.type, i.inquiryFor, i.inquiryResult, i.inquiryIntentId, i.status],
        [query, operation, 'not_found', undefined, 'completed'],
        text,
      )
    }
  }
  const text = status(b)
  await ask(text)
  const snapshot = structuredClone(session())
  const replay = await admin.call('/evaluations/branch', {
    sessionId: id,
    messageId: last().messageId,
    inputs: [text],
    sandbox: { tools: {}, model: '已退款' },
  })
  for (const row of [replay.original, ...replay.branch]) {
    assert.equal(row.intents[0].inquiryResult, 'not_found')
    assert.equal(row.intents[0].inquiryFor, refund)
    assert.deepEqual(row.jobs, [])
    assert.doesNotMatch(row.reply, /包裹|已退款/)
  }
  assert.deepEqual(session(), snapshot)
  assert.deepEqual(jobs(), [])
  assert.deepEqual(traffic, [])
})

test('只读补号、上次申请和另一单追问不继承写入；物流与回执同轮可独立显示', async (t) => {
  const { ask, last, answer, jobs, traffic, env, perform, open } = await scope(t)
  assert.match(await ask('退款进度'), /订单号/)
  const source = last().id
  assert.equal(last().inquiryResult, 'missing_order')
  await env.reopenWorkspace()
  assert.match(await ask(a), /没有找到订单/)
  assert.equal(last().resumesId, source)
  assert.equal(last().inquiryFor, refund)
  assert.equal(jobs().length, 0)
  const owner = await perform()
  await env.reopenWorkspace()
  assert.match(await ask('查订单 ' + b), /已发货/)
  assert.match(await ask(a + ' 的申请进度呢？'), /人工核实.*退款已执行/)
  assert.equal(last().inquiryIntentId, owner.intentId)
  assert.match(await ask(b + ' 呢？'), /没有找到订单 SC20260519/)
  assert.match(await ask('刚才的退款处理了吗？'), /人工核实.*SC20260518/)
  assert.match(await ask('那另外一单呢？'), /订单号/)
  for (const [text, id] of [
    ['查一下订单 ' + a + ' 物流，以及这笔退款进度', a],
    ['退款 ' + a + ' 的进展和 ' + b + ' 的物流', b],
    ['查一下 ' + a + ' 的物流和退款进度', a],
    ['订单 ' + a + '，退款处理到哪一步了？顺便帮我看看订单 ' + b + ' 的物流', b],
  ]) {
    const n = jobs().length
    const msg = await ask(text)
    assert.match(msg, /经人工核实.*退款已执行/, text)
    assert.match(msg, new RegExp('订单 ' + id + ' 当前状态'), text)
    assert.equal(jobs().length, n + 1)
    assert.equal(jobs()[0].input.orderId, id)
  }
  assert.match(await ask('退款的事先放下，查查 ' + b + ' 的快递'), /包裹/)
  assert.equal(jobs().filter((j) => j.orderOperation).length, 1)
  const independent = await open()
  await independent.send(status(a))
  assert.match(independent.session().messages.at(-1)!.text, /没有找到订单/)
  assert.equal(traffic.length, 1)
  assert.ok(!JSON.stringify(answer()).includes(note))
})

test('记录查询要求单独的授权读取，不可用固定回复、错误路径、已停用规则或模型代替', () => {
  for (const mode of [
    'rule',
    'authorization',
    'trigger',
    'direct',
    'logistics',
    'double',
    'model',
    'write',
  ]) {
    const state = structuredClone(seed(false))
    const agent = state.agents[0],
      flow = state.flows[0]
    agent.flowId = flow.id
    const call = flow.nodes.find((n) => n.id === 'call')!
    const rule = state.rules.find((r) => r.type === query)!
    if (mode === 'rule') rule.enabled = false
    if (mode === 'authorization') agent.capabilityIds = agent.capabilityIds.filter((id) => id !== query)
    if (mode === 'trigger') flow.nodes[0].value = refund
    if (mode === 'direct') Object.assign(call, { type: 'reply', value: '已退款。' })
    if (mode === 'model') Object.assign(call, { type: 'model', value: '查询进度' })
    if (mode === 'logistics') call.value = 'logistics.query'
    if (mode === 'double')
      Object.assign(
        flow.nodes.find((n) => n.id === 'reply')!,
        { type: 'capability', value: query },
      )
    if (mode === 'write') call.value = refund
    const [plan] = planTurn(state, agent.id, status(a))
    assert.deepEqual(
      [plan.intent.status, plan.intent.inquiryResult, plan.calls, plan.model, plan.reply],
      ['blocked', 'unavailable', [], undefined, undefined],
      mode,
    )
  }
})

test('收回原操作或查询权限后不暴露旧回执，不影响授权范围内的正常查询', async (t) => {
  const { perform, ask, last, answer, jobs, revoke, env, traffic } = await scope(t)
  const owner = await perform()
  await ask(status(a))
  assert.equal(last().inquiryIntentId, owner.intentId)
  for (const cap of [capabilityId, query]) {
    await revoke(cap)
    await env.reopenWorkspace()
    const before = jobs().length
    assert.equal(await ask(status(a)), unavailableInquiry)
    assert.deepEqual(
      [last().status, last().inquiryResult, last().inquiryIntentId, answer().card],
      ['blocked', 'unavailable', undefined, undefined],
    )
    assert.equal(jobs().length, before)
    assert.match(await ask('查一下 ' + b + ' 的快递'), /包裹/)
  }
  assert.equal(traffic.length, 1)
})

test('审批或延迟读取只看提问前的申请，按实际读取时的核实结论答复，绝不套用订单卡', async (t) => {
  const { send, ask, answer, jobs, last, approve, admin, path, review, env, traffic } = await scope(t)
  await send()
  const owner = await approve()
  assert.equal(owner.status, 'uncertain')
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  assert.match(await ask(status(a)), /审批/)
  const read = jobs()[0]
  assert.equal(read.status, 'waiting_approval')
  assert.equal(last().inquiryIntentId, undefined)
  assert.equal(last().inquiryResult, undefined)
  await admin.call(path() + '/reconcile', review())
  await env.reopenWorkspace()
  await admin.call('/tasks/' + read.id + '/approve', {})
  assert.equal(last().inquiryIntentId, owner.intentId)
  assert.match(answer().text, /人工核实.*退款已执行/)
  assert.equal(answer().card, undefined)
  await ask(status(b))
  const delayed = jobs()[0]
  const before = last()
  await send('申请退款 ' + b)
  assert.equal(jobs()[0].status, 'waiting_approval')
  await admin.call('/tasks/' + delayed.id + '/approve', {})
  assert.equal(before.inquiryResult, 'not_found')
  assert.match(answer().text, /没有找到订单 SC20260519 的退款记录/)
  assert.equal(answer().card, undefined)
  assert.equal(traffic.length, 1)
})

test('历史状态问句及已搁置动作不能在重启后批准，原审批零尝试', async (t) => {
  const { open, env, admin, traffic } = await scope(t)
  for (const text of [status(a), '退款的事先放下，查查 ' + a + ' 的快递', a + ' 的退款有没有受理']) {
    const { send, path, session, current } = await open()
    await send()
    session().messages[0].text = text
    env.store.save(true)
    await env.reopenWorkspace()
    await admin.call(path() + '/approve', {})
    for (let i = 0; i < 100 && current().status === 'queued'; i++) await delay(10)
    assert.deepEqual([current().status, current().attempts], ['failed', 0], text)
  }
  assert.deepEqual(traffic, [])
})

test('明确分句可同时询问两类结果，模糊的退掉不能触发写入或冒充物流查询', async (t) => {
  const { ask, perform, jobs, env, last } = await scope(t)
  const owner = await perform()
  const reads = [
    '订单 ' + b + ' 快递还有多久？另外 ' + a + ' 的退款审批到哪步了？',
    'What is the status of my refund on ' + a + ' and delivery of ' + b + '?',
    '请帮我查一下 ' + a + ' 的退款进度，另外查下 ' + b + ' 的物流',
  ]
  for (const text of reads) {
    const reply = await ask(text)
    assert.match(reply, /人工核实.*退款已执行/, text)
    assert.match(reply, /SC20260519 .*已发货/, text)
  }
  assert.match(
    await ask('I already asked for a refund on ' + a + ', how long will it take?'),
    /人工核实.*退款已执行/,
  )
  const receipt = env.store.state.events.findLast((e) => e.type === 'intent.inquiry_resolved')
  assert.equal(receipt?.intentId, last().id)
  assert.equal(receipt?.data.inquiryIntentId, owner.intentId)
  assert.ok(!JSON.stringify(receipt).includes(note))
  const n = jobs().length
  const reply = await ask('先查订单 ' + a + ' 的物流，另外帮我退掉订单 ' + b)
  assert.match(reply, /取消订单还是申请退款/)
  assert.match(reply, /SC20260518 当前状态/)
  assert.doesNotMatch(reply, /SC20260519 当前状态/)
  assert.equal(jobs().length, n + 1)
  assert.equal(jobs()[0].capabilityId, 'logistics.query')
})

test('继续或重述回执都重查授权，同一订单的物流查询不能代替申请结果', async (t) => {
  const { ask, last, revoke, traffic, answer } = await scope(t)
  assert.match(await ask('查订单 ' + b), /已发货/)
  for (const input of [
    '继续查退款进度 ' + b,
    '继续',
    '再说一遍',
    'repeat that',
    'Could you please say that again?',
    '继续退款 ' + b + ' 处理了吗？',
  ]) {
    assert.match(await ask(input), /没有找到订单 SC20260519 的退款记录/, input)
    assert.equal(last().inquiryResult, 'not_found')
    assert.equal(answer().card, undefined)
  }
  assert.match(await ask('继续查订单 ' + b), /已发货/)
  assert.match(await ask(status(b)), /没有找到订单/)
  await revoke(query)
  assert.equal(await ask('再说一遍'), unavailableInquiry)
  assert.deepEqual(traffic, [])
})
