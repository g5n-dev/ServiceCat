import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, capabilityId as cap, good, orderId as a, other as b } from './connectorFixture.ts'
import { planTurn } from '../server/intent.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { unverifiedOrderReply } from '../server/orderReply.ts'
import { orderReference } from '../server/orderReference.ts'
import { evaluateSandbox } from '../server/sandbox.ts'

const credit = '办理返款 '
const alias = 'service.credit'

async function setup(t: TestContext, template = '{{result}}') {
  const ctx = await fixture(t)
  const { env, admin } = ctx
  const original = env.store.state.rules.find((r) => r.type === alias)!
  await admin.call('/rules', { ...original, id: 'alt', type: 'service.rebate', keywords: ['返还货款'] })
  const graph = structuredClone(env.store.state.flows[0])
  graph.nodes = [
    { id: 's', type: 'trigger', value: alias, label: '返款', x: 0, y: 0 },
    { id: 'otherwise', type: 'trigger', value: '*', label: '其他', x: 0, y: 200 },
    { id: 'if', type: 'condition', value: 'text=加急', label: '是否加急', x: 100, y: 0 },
    { id: 'lookup', type: 'capability', value: 'order.query', label: '核对原单', x: 200, y: 0 },
    { id: 'write', type: 'capability', value: cap, label: '仓库退款', x: 300, y: 0 },
    { id: 'after', type: 'capability', value: 'order.query', label: '核对变更', x: 400, y: 0 },
    { id: 'bound', type: 'capability', value: '', label: '执行原业务', x: 100, y: 200 },
    { id: 'reply', type: 'reply', value: template, label: '按结果回复', x: 500, y: 0 },
  ]
  graph.edges = [
    { id: 'one', source: 's', target: 'if' },
    { id: 'yes', source: 'if', target: 'lookup', branch: 'yes' },
    { id: 'no', source: 'if', target: 'reply', branch: 'no' },
    { id: 'do', source: 'lookup', target: 'write' },
    { id: 'post', source: 'write', target: 'after' },
    { id: 'done', source: 'after', target: 'reply' },
    { id: 'other', source: 'otherwise', target: 'bound' },
    { id: 'end', source: 'bound', target: 'reply' },
  ]
  await admin.call('/flows', graph)
  await admin.call('/agents', { ...env.store.state.agents[0], flowId: graph.id })
  ctx.response.body = good
  return ctx
}

test('外部别名和另一变更同时出现时，预览、正式对话、离线样本和隔离分叉均先澄清', async (t) => {
  const { env, admin, open, traffic } = await setup(t)
  for (const text of [
    '加急办理返款 ' + a + '，取消订单 ' + a,
    '取消订单 ' + a + ' 或者加急办理返款 ' + a,
    '加急办理返款和返还货款 ' + a,
    '加急办理返款 ' + a + '，退款 ' + a + ' 哪个更快？',
    '加急办理返款 ' + a + '，取消订单 ' + b,
    '加急办理返款，取消订单',
  ]) {
    const { id, session, send, jobs } = await open()
    await send(text)
    assert.deepEqual(jobs(), [], text)
    assert.match(session().messages.at(-1)!.text, /多个变更|需要办理哪一项/, text)
    const state = env.store.state
    const messageId = session().messages[0].id
    const item = {
      id: 'case',
      agentId: 'mia',
      text,
      expected: alias,
      origin: { kind: 'turn' as const, sessionId: id, messageId },
    }
    for (const plans of [planTurn(state, 'mia', text), prepareEvaluations(state)(item).plan()]) {
      assert.equal(plans.length, 2, text)
      for (const p of plans) {
        assert.equal(p.intent.competing, true, text)
        assert.equal(p.intent.status, 'missing', text)
        assert.deepEqual(p.calls, [])
      }
    }
    assert.deepEqual(evaluateSandbox({ ...state, evaluations: [item] }, { tools: {} })[0].steps, [])
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    assert.deepEqual(original.jobs, [])
    if (!text.includes(a)) {
      await send(a)
      assert.deepEqual(jobs(), [])
      await send('只办加急办理返款 ' + a)
      assert.equal(jobs().filter((j) => j.orderOperation).length, 1)
    }
  }
  assert.equal(traffic.length, 0)
})

test('直接回复分支没有仓库回执时不承诺成功，改走实际变更分支后仅批准原单一次', async (t) => {
  const claim = '退款成功，三日内到账。'
  const { open, env, admin, traffic } = await setup(t, claim)
  const { send, jobs, session, current, approve } = await open()
  await send(credit + a)
  assert.deepEqual(jobs(), [])
  assert.ok(session().messages.at(-1)!.text.includes(unverifiedOrderReply))
  await send('加急' + credit + a)
  assert.equal(current().status, 'waiting_approval')
  assert.equal(current().attempts, 0)
  assert.equal(traffic.length, 0)
  await env.reopenWorkspace()
  const [after, write, first] = jobs()
  assert.deepEqual(
    [first.capabilityId, write.capabilityId, after.capabilityId],
    ['order.query', cap, 'order.query'],
  )
  if (first.status === 'waiting_approval') await admin.call('/tasks/' + first.id + '/approve', {})
  const job = await approve()
  if (after.status === 'waiting_approval') await admin.call('/tasks/' + after.id + '/approve', {})
  assert.equal(job.status, 'completed', job.error)
  assert.deepEqual(
    traffic.map((r) => [r.key, r.body.intent, r.body.orderId]),
    [[job.id, alias, a]],
  )
  await env.reopenWorkspace()
  await send('第一笔退款 ' + a + ' 有结果了吗？')
  assert.equal(session().intents.at(-1)!.inquiryTaskId, job.id)
  assert.ok(session().messages.every((m) => !m.text.includes(claim)))
  assert.equal(traffic.length, 1)
})

test('拒绝提交和只咨询作用于当前申请，停办后重启不可再批，不撤回另一个客户的审批', async (t) => {
  const { open, env, admin, traffic } = await fixture(t)
  const keep = await open()
  await keep.send()
  await keep.send('查物流 ' + b)
  await keep.send('不用了')
  assert.equal(keep.current().status, 'waiting_approval')
  for (const phrase of [
    '不要提交',
    '先别执行',
    '别真的提交',
    '我只是问问',
    '先别处理',
    '不要了',
    '不用了',
    '暂时不要',
    '先不用了',
  ]) {
    for (const command of [credit, '申请退款 ']) {
      const single = await open()
      await single.send(command + a + '，' + phrase)
      assert.deepEqual(single.jobs(), [], command + phrase)
      const split = await open()
      await split.send(command + a)
      const id = split.current().id
      await split.send(phrase)
      assert.equal(split.current().status, 'cancelled', command + ' -> ' + phrase)
      assert.equal(split.current().attempts, 0)
      await admin.call('/tasks/' + id + '/approve', {}, 400)
    }
  }
  await env.reopenWorkspace()
  assert.equal(keep.current().status, 'waiting_approval')
  assert.equal(traffic.length, 0)
})

test('历史待审任务即使先前漏识别了同一轮的竞争变更或后置否定也不能投递', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const competing of [true, false]) {
    const { send, current, session, approve } = await open()
    await send(credit + a)
    const owner = session().intents[0]
    const message = session().messages[0]
    const job = current()
    message.text += competing ? '，取消订单 ' + a : '，不要提交'
    job.input.text = message.text
    delete owner.orderAttempt
    if (competing)
      session().intents.push({
        ...owner,
        id: 'sibling',
        type: 'order.cancel',
        ruleId: 'order.cancel',
        capabilityId: 'order.cancel',
      })
    await env.reopenWorkspace()
    const done = await approve()
    assert.deepEqual([done.status, done.attempts], ['failed', 0])
    assert.match(done.error!, /多项变更|暂不办理/)
  }
  assert.equal(traffic.length, 0)
})

test('只由端点名称绑定的外部别名仍要求完整单号，否定、冲突和查状态均不提交', async (t) => {
  const { env, admin, open, cap: base, traffic } = await fixture(t)
  const id = 'warehouse.refunded'
  await admin.call('/capabilities', { ...base, id })
  const agent = env.store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, id] })
  const original = env.store.state.rules.find((r) => r.type === alias)!
  await admin.call('/rules', { ...original, capabilityId: id })
  for (const text of [
    '办理返款',
    '不要办理返款 ' + a,
    '办理返款 ' + a + '，取消订单 ' + a,
    '办理返款 ' + a + ' 处理了吗？',
  ]) {
    const sample = await open()
    await sample.send(text)
    assert.ok(
      sample.jobs().every((j) => j.capabilityId === 'order.query'),
      text,
    )
  }
  const sample = await open()
  await sample.send(credit + a)
  assert.equal(sample.jobs()[0].status, 'waiting_approval')
  await env.reopenWorkspace()
  await sample.send('撤回办理返款 ' + a)
  assert.equal(sample.jobs()[0].status, 'cancelled')
  assert.equal(traffic.length, 0)
})

test('直接单号、全角、重复号、金额和非连续编号不混淆，逐次调用结果独立', () => {
  for (const text of [a, 'ｓｃ２０２６０５１８', 'sc 20260518', 'Ｓ Ｃ 20260518']) {
    const first = orderReference(text)
    assert.deepEqual(first, { ids: [a], ambiguous: false, slotOnly: true })
    first.ids.pop()
    assert.deepEqual(orderReference(text).ids, [a])
  }
  const source = '查订单 ' + a + '，查物流 ' + b + '，查订单 ' + a + '、' + b
  assert.deepEqual(orderReference(source).ids, [a, b])
  for (const text of ['SC2026051', 'SC2026 0518', '退款 20 元，查物流 ' + a]) {
    assert.equal(orderReference(text).ambiguous, true, text)
    assert.deepEqual(orderReference(source).ids, [a, b])
  }
})
