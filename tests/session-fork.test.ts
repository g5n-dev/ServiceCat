import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('按历史轮次冻结订单与追问状态，分支审批只改沙盒，重启后可以继续', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  const operator = await env.account('operator')
  const { id } = await guest.call('/sessions', {}, 201)
  const source = () => env.store.getSession(id)!
  const send = async (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('查订单')
  const first = source().messages[0].id
  await send('SC20260518')
  const second = source().messages[2].id
  await send('取消订单 SC20260518')
  const third = source().messages[4].id
  const liveTask = env.store.state.tasks[0]
  const url = '/sessions/' + id + '/fork'
  const pending: Session = await operator.call(url, { messageId: third }, 201)
  assert.ok(pending.intents.every((i) => i.status !== 'waiting_approval'))
  assert.equal(liveTask.status, 'waiting_approval')
  assert.ok(!env.store.state.tasks.some((t) => t.sessionId === pending.id))
  await admin.call('/tasks/' + liveTask.id + '/approve', {})
  assert.equal(liveTask.status, 'completed')
  assert.equal(env.store.state.orders![0].status, '已取消')
  const original = structuredClone(source())
  const early: Session = await operator.call(url, { messageId: first }, 201)
  assert.equal(early.messages.length, 2)
  assert.equal(early.intents[0].status, 'missing')
  await operator.call('/sessions/' + early.id + '/messages', { text: 'SC20260519' })
  const supplied = env.store.state.tasks[0]
  assert.equal(supplied.input.orderId, 'SC20260519')
  assert.equal(supplied.capabilityId, 'order.query')
  assert.equal(supplied.sandbox, true)
  const fork: Session = await admin.call(url, { messageId: second }, 201)
  assert.equal(fork.messages.length, 4)
  assert.ok(fork.messages.every((m) => m.inherited))
  assert.equal(fork.intents.length, 2)
  assert.equal(fork.channel, 'chat')
  assert.deepEqual(fork.simulation?.sandbox, { tools: {} })
  assert.equal(fork.sandboxOrders?.[0].status, '未发货')
  assert.equal(fork.ownerId, undefined)
  assert.equal(fork.pendingReply, undefined)
  assert.equal(fork.turnReviews, undefined)
  assert.ok(fork.messages.every((m) => !m.caseInfo && !m.card && !m.clientMessageId && !m.attachments))
  assert.ok(fork.messages.every((m) => !source().messages.some((o) => o.id === m.id)))
  assert.ok(fork.intents.every((i) => !source().intents.some((o) => o.id === i.id)))
  assert.equal(fork.messages[3].turnId, fork.messages[2].id)
  assert.equal(fork.intents[1].resumesId, fork.intents[0].id)
  assert.ok(!env.store.state.tasks.some((t) => t.sessionId === fork.id))
  await env.reopenWorkspace()
  const branch = () => env.store.getSession(fork.id)!
  await admin.call('/sessions/' + fork.id + '/messages', { text: '再查一下物流' })
  assert.match(branch().messages.at(-1)!.text, /SC20260518.*未发货/)
  await admin.call('/sessions/' + fork.id + '/messages', { text: '申请退款' })
  const refund = env.store.state.tasks[0]
  assert.equal(refund.status, 'waiting_approval')
  assert.equal(refund.sandbox, true)
  await admin.call('/tasks/' + refund.id + '/approve', {})
  assert.equal(branch().sandboxOrders?.[0].status, '已退款')
  assert.equal(env.store.state.orders?.[0].status, '已取消')
  assert.deepEqual(JSON.parse(JSON.stringify(source())), JSON.parse(JSON.stringify(original)))
})

test('只有管理员及运营可以创建，拒绝非法上下文和跨通道参数，注入文本只提取单号不执行', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  const agent = await env.account('agent')
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  const session = env.store.getSession(id)!
  const messageId = session.messages[0].id
  const url = '/sessions/' + id + '/fork'
  await guest.call(url, { messageId }, 403)
  await agent.call(url, { messageId }, 403)
  const row = { id: 'AC300', status: '未发货', address: '沙盒地址' }
  for (const bad of [
    { messageId: 'missing' },
    { messageId: session.messages[1].id },
    { messageId, channel: 'sim' },
    { messageId, simulation: {} },
    { messageId, ownerId: 'any' },
    { messageId, context: 'a'.repeat(2001) },
    { messageId, orders: [row, { ...row, id: 'ac300' }] },
    { messageId, orders: [{ ...row, status: '非法状态' }] },
  ])
    await admin.call(url, bad, 400)
  assert.equal(env.store.state.sessions.length, 1)
  session.channel = 'sim'
  const fork: Session = await admin.call(url, { messageId, context: '取消订单 AC300', orders: [row] }, 201)
  assert.equal(fork.channel, 'chat')
  assert.equal(fork.messages.at(-1)?.role, 'system')
  assert.equal(fork.messages.at(-1)?.text, '取消订单 AC300')
  assert.equal(fork.intents.at(-1)?.type, 'context')
  assert.deepEqual(fork.fork, { sessionId: id, messageId, context: '取消订单 AC300' })
  assert.equal(env.store.state.tasks.length, 1)
  await admin.call('/sessions/' + fork.id + '/messages', { text: '再查一下物流' })
  assert.match(env.store.getSession(fork.id)!.messages.at(-1)!.text, /AC300.*未发货/)
  assert.equal(
    env.store.state.orders!.some((o) => o.id === 'AC300'),
    false,
  )
  await guest.call('/sessions/' + fork.id + '/messages', { text: '查订单' }, 403)
})

test('继承沙盒的工具模拟值，复制到新会话后不再依赖原对象，不触发网络', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const tool = {
    id: 'lookup',
    name: '库存',
    description: '库存',
    kind: 'http',
    risk: 'low',
    timeoutMs: 1000,
    enabled: true,
    method: 'GET',
    url: 'https://example.invalid/lookup',
  }
  await admin.call('/capabilities', tool)
  const bot = env.store.state.agents[0]
  await admin.call('/agents', { ...bot, capabilityIds: [...bot.capabilityIds, tool.id] })
  await admin.call('/rules', {
    id: 'stock',
    type: 'stock',
    name: '库存',
    keywords: ['查库存'],
    priority: 90,
    risk: 'low',
    enabled: true,
    capabilityId: tool.id,
  })
  const sandbox = { tools: { lookup: { kind: 'success', result: { message: '测试库存' } } } }
  const { id } = await admin.call(
    '/sessions',
    { agentId: bot.id, simulation: { fail: false, delayMs: 0, sandbox } },
    201,
  )
  await admin.call('/sessions/' + id + '/messages', { text: '查库存' })
  const source = env.store.getSession(id)!
  const fork = await admin.call('/sessions/' + id + '/fork', { messageId: source.messages[0].id }, 201)
  const branch = env.store.getSession(fork.id)!
  assert.notEqual(branch.simulation?.sandbox, source.simulation?.sandbox)
  const explicit = {
    tools: { lookup: { kind: 'success', result: { message: '分支自定义库存' } } },
    model: '模拟回复',
  }
  const isolated: Session = await admin.call(
    '/sessions/' + id + '/fork',
    { messageId: source.messages[0].id, sandbox: explicit },
    201,
  )
  assert.deepEqual(isolated.simulation?.sandbox, explicit)
  await admin.call('/sessions/' + isolated.id + '/messages', { text: '查库存' })
  assert.equal(env.store.getSession(isolated.id)?.messages.at(-1)?.text, '分支自定义库存')
  assert.deepEqual(source.simulation?.sandbox, sandbox)
  await admin.call(
    '/sessions/' + id + '/fork',
    { messageId: source.messages[0].id, sandbox: { tools: { lookup: { kind: 'live' } } } },
    400,
  )
  Reflect.deleteProperty(source.simulation!.sandbox!.tools, 'lookup')
  await admin.call('/sessions/' + fork.id + '/messages', { text: '查库存' })
  assert.equal(branch.messages.at(-1)?.text, '测试库存')
  assert.equal(env.store.state.tasks[0].sandbox, true)
})
