import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import type { planPreview } from '../server/intent.ts'
import { environment } from './httpFixture.ts'

const first = 'SC20260518'
const other = 'SC20260519'
type Env = Awaited<ReturnType<typeof environment>>
const write = (capability: string) => /^order\.(cancel|refund|address)$/.test(capability)

async function conversation(env: Env) {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
  async function verify(expected: string[]) {
    const { id: messageId, text } = user()
    const origin = { kind: 'turn' as const, messageId, sessionId: id }
    const source = prepareEvaluations(env.store.state)({
      id: 'turn',
      agentId: session().agentId,
      expected: 'unknown',
      origin,
      text,
    })
    assert.equal(source.contextError, undefined)
    const plans = source.plan()
    assert.deepEqual(plans.flatMap((p) => p.calls.map((c) => c.id)).filter(write), expected, text)
    const { original, branch } = await env.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    for (const item of [original, ...branch])
      assert.deepEqual(
        item.jobs.map((j: { capabilityId: string }) => j.capabilityId).filter(write),
        expected,
        text,
      )
    assert.deepEqual(
      jobs()
        .map((j) => j.capabilityId)
        .filter(write),
      expected,
      text,
    )
    return plans
  }
  return { send, session, user, jobs, verify }
}

test('另一笔订单没有编号时，仅执行已指明的查单，分支使用查单原话，补号后只送审另一笔', async (t) => {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  flow.nodes.find((n) => n.id === 'if')!.value = 'text=退款'
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const lookup = '查订单 ' + first
  for (const [text, type] of [
    [lookup + '，另一笔订单申请退款', 'order.refund'],
    ['申请退款另一单，' + lookup, 'order.refund'],
    [lookup + '，帮我取消另一笔订单', 'order.cancel'],
    ['取消别的订单；' + lookup, 'order.cancel'],
    [lookup + ', refund another order', 'order.refund'],
  ]) {
    const { send, user, jobs, verify } = await conversation(env)
    const preview: ReturnType<typeof planPreview> = await env.admin.call('/preview', { agentId: 'mia', text })
    const proposed = preview.intents.find((i) => i.type === type)!
    assert.equal(proposed.status, 'missing', text)
    assert.equal(proposed.entities.orderId, undefined)
    assert.deepEqual(
      preview.traces.flatMap((trace) => trace.calls.map((c) => c.id)),
      ['order.query'],
    )
    await send(text)
    assert.equal(user().text, text)
    const plans = await verify([])
    assert.equal(plans.find((p) => p.intent.type === 'order.query')?.conditions?.[0].branch, 'no')
    assert.deepEqual(
      jobs().map((j) => [j.input.text, j.input.orderId, j.status]),
      [[lookup, first, 'completed']],
    )
    await env.reopenWorkspace()
    await send(other)
    await verify([type])
    assert.equal(jobs()[0].input.orderId, other)
    assert.equal(jobs()[0].status, 'waiting_approval')
  }
})

test('明确改办别单不借已查号码，回答订单号仍可补槽', async (t) => {
  const env = await environment(t)
  for (const text of [
    '取消别的订单',
    '退款其他订单',
    'refund another order',
    'refund a different order',
    'refund the other one',
  ]) {
    const { send, jobs, verify } = await conversation(env)
    await send('查订单 ' + first)
    await send(text)
    const [request] = await verify([])
    assert.equal(request.intent.status, 'missing')
    assert.equal(request.intent.entities.orderId, undefined)
    await send('我的订单号是 ' + other)
    await verify([request.intent.type])
    assert.equal(jobs()[0].input.orderId, other)
  }
})

test('带编号的插问和陈述不是待变更单号的回答，之后明确报号仍可办理', async (t) => {
  const env = await environment(t)
  for (const text of [
    first + ' 是哪个商品',
    '哪个商品是订单 ' + first,
    'Which product is ' + first + '?',
    first + ' 之前送到了',
    '订单 ' + first + ' 多少钱？',
  ]) {
    const { send, jobs, verify } = await conversation(env)
    await send('取消订单')
    await send(text)
    await verify([])
    await send(other)
    await verify(['order.cancel'])
    assert.equal(jobs()[0].input.orderId, other)
  }
})

test('同单条件撤销、独立不同订单和单号更正仍保留正确目标', async (t) => {
  const env = await environment(t)
  for (const [text, id] of [
    ['查订单 ' + first + '，没发货就取消', first],
    ['帮我取消另一笔订单 ' + other, other],
    ['取消另一笔订单，单号是 ' + other, other],
  ]) {
    const { send, jobs, verify } = await conversation(env)
    await send(text)
    await verify(['order.cancel'])
    assert.equal(jobs().find((j) => j.capabilityId === 'order.cancel')!.input.orderId, id)
  }
  const { send, jobs, verify } = await conversation(env)
  await send('申请退款')
  await send('我的订单编号是 ' + first)
  await verify(['order.refund'])
  await env.admin.call('/tasks/' + jobs()[0].id + '/approve', {})
  assert.equal(jobs()[0].status, 'completed')
})

test('旧审批重启后复核原轮和补号，单号归属不明时零派发', async (t) => {
  const env = await environment(t)
  const before = structuredClone(env.store.state.orders)
  for (const [prior, actual, stored] of [
    ['', '查订单 ' + first + '，取消另一笔订单'],
    ['查订单 ' + first, '取消别的订单'],
    ['取消订单', first + ' 是哪个商品'],
    ['取消订单', first + ' 之前送到了'],
    ['取消订单', first + ' 是哪个商品', first],
  ]) {
    const { send, user, jobs } = await conversation(env)
    if (prior) await send(prior)
    await send(prior === '取消订单' ? first : '取消订单 ' + first)
    const [job] = jobs()
    assert.equal(job.status, 'waiting_approval')
    // Simulate an older planner that attached the wrong order to the
    // operator's approval despite retaining the original user wording.
    user().text = actual
    job.input.text = stored ?? actual
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const [blocked] = jobs()
    assert.equal(blocked.status, 'failed', actual)
    assert.equal(blocked.attempts, 0)
    assert.match(blocked.error!, /重新发起/)
    assert.ok(!env.store.state.events.some((e) => e.taskId === job.id && e.type === 'execution.dispatched'))
    assert.deepEqual(env.store.state.orders, before)
  }
})

test('只执行明确带编号的写操作，另一笔物流询问不借号', async (t) => {
  const env = await environment(t)
  const { send, verify, jobs } = await conversation(env)
  const text = '取消订单 ' + first
  await send(text + '，另一单查物流')
  const plans = await verify(['order.cancel'])
  assert.equal(plans.find((p) => p.intent.type === 'logistics.query')?.intent.status, 'missing')
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.input.text, j.input.orderId]),
    [['order.cancel', text, first]],
  )
  const [job] = jobs()
  await env.reopenWorkspace()
  await env.admin.call('/tasks/' + job.id + '/approve', {})
  assert.equal(jobs()[0].status, 'completed')
})

test('指向另一单的拒绝不撤销当前审批，明确点名后仍能撤回', async (t) => {
  const env = await environment(t)
  for (const phrase of ['不要退款另一笔订单', "Don't refund another order"]) {
    const { send, jobs } = await conversation(env)
    await send('申请退款')
    await send('My order number is ' + first)
    const [original] = jobs()
    assert.equal(original.status, 'waiting_approval')
    await send(phrase)
    assert.equal(original.status, 'waiting_approval')
    assert.equal(jobs().length, 1)
    await send('不要退款 ' + first)
    assert.equal(original.status, 'cancelled')
    assert.equal(original.attempts, 0)
  }
})
