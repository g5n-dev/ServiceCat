import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { State, Session } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

function customerView(payload: State, sessionId: string) {
  const keys = Object.keys(payload)
  for (const key of [
    'models',
    'agents',
    'orders',
    'capabilities',
    'events',
    'policy',
    'interruption',
    'tasks',
    'rules',
    'flows',
    'settings',
    'versions',
    'evaluations',
    'cards',
  ])
    assert.ok(!keys.includes(key), 'customer must not receive ' + key)
  assert.deepEqual(
    payload.sessions.map((s) => s.id),
    [sessionId],
  )
  const s = payload.sessions[0]
  assert.equal(s.intents, undefined)
  assert.equal(s.agentId, undefined)
  assert.ok(s.messages.every((m) => !m.model))
}

test('anonymous guest and two named customers have separate sessions across HTTP and live event updates', async (t) => {
  const { browser, guest, account } = await environment(t)
  await browser().call('/state', undefined, 401)
  const clients = [guest, await account('customer', '客户甲'), await account('customer', '客户乙')]
  const ids: string[] = []
  for (const client of clients) {
    const session = await client.call('/sessions', { channel: 'chat' }, 201)
    ids.push(session.id)
    assert.equal(session.intents, undefined)
    assert.equal(session.agentId, undefined)
    const partial = await client.call('/sessions/' + session.id + '/partial', { text: '查看昨天订单' })
    assert.deepEqual(partial, { ok: true })
    await client.call('/sessions/' + session.id + '/messages', { text: '查订单 SC20260519' })
  }
  for (const [i, client] of clients.entries()) {
    customerView(await client.call('/state'), ids[i])
    const other = ids[(i + 1) % ids.length]
    await client.call('/sessions/' + other + '/messages', { text: '咨询' }, 403)
    await client.call('/sessions/' + other + '/takeover', {}, 403)
    await client.call('/sessions/' + other + '/end', {}, 403)
    await client.call('/models/speech', { sessionId: other, text: '语音' }, 403)
    await client.call('/auth/users', undefined, 403)
    await client.call('/models', undefined, 403)
    await client.call('/agents', {}, 403)
    await client.call('/policy', {}, 403)
    await client.call('/interruption', {}, 403)
    await client.call('/settings', {}, 403)
  }
  const stream = await guest.events()
  try {
    const first = await stream.read()
    assert.equal(first.type, 'snapshot')
    customerView(first.data, ids[0])
    await clients[1].call('/sessions/' + ids[1] + '/messages', { text: '我的专属消息' })
    await clients[0].call('/sessions/' + ids[0] + '/messages', { text: '访客咨询' })
    const patch = await stream.read()
    assert.equal(patch.type, 'patch')
    customerView(patch.data, ids[0])
    assert.ok(!JSON.stringify(patch.data).includes('我的专属消息'))
  } finally {
    await stream.cancel()
  }
})

test('only the administrator can approve writes; service agents may take over and reply, with read-only task summaries', async (t) => {
  const { admin, account, guest } = await environment(t)
  const desk = await account('agent')
  const operator = await account('operator')
  const customer = await account('customer')
  const session: Session = await customer.call('/sessions', {}, 201)
  const route = '/sessions/' + session.id
  await customer.call(route + '/messages', { text: '取消昨天的订单' })
  const pending: State = await admin.call('/state')
  const job = pending.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  assert.equal(pending.orders![0].status, '未发货')
  const visible = await desk.call('/state')
  assert.deepEqual(Object.keys(visible).sort(), ['sessions', 'tasks'])
  assert.equal(visible.sessions[0].intents, undefined)
  assert.equal(visible.sessions[0].messages.at(-1).model, undefined)
  assert.equal(visible.tasks[0].id, job.id)
  for (const key of ['input', 'result', 'error']) assert.ok(!(key in visible.tasks[0]))
  for (const client of [operator, desk, customer, guest]) {
    await client.call('/tasks/' + job.id + '/approve', {}, 403)
    await client.call('/tasks/' + job.id + '/cancel', {}, 403)
  }
  await desk.call('/sessions', {}, 403)
  await desk.call('/auth/users', undefined, 403)
  await desk.call('/models', undefined, 403)
  await desk.call('/policy', pending.policy, 403)
  await desk.call('/interruption', pending.interruption, 403)
  await desk.call(route + '/takeover', {})
  await desk.call(route + '/messages', { text: '正在等待审核' })
  const live = await customer.call('/state')
  assert.equal(live.sessions[0].messages.at(-1).role, 'operator')
  assert.equal(live.sessions[0].messages.at(-1).text, '正在等待审核')
  assert.equal((await admin.call('/state')).tasks[0].status, 'waiting_approval')
  await admin.call('/tasks/' + job.id + '/approve', {})
  const after: State = await admin.call('/state')
  assert.equal(after.tasks[0].status, 'completed')
  assert.equal(after.orders![0].status, '已取消')
  assert.ok(!('result' in (await desk.call('/state')).tasks[0]))
})

test('operator can publish business and interruption policies and select a configured model without editing endpoints or credentials', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const registered = {
    name: '本机测试模型',
    provider: 'openai',
    model: 'local-fixture',
    baseUrl: 'http://127.0.0.1:4321/v1',
    apiKey: credential(),
    active: false,
  }
  const model = await admin.call('/models', registered, 201)
  const cap = {
    id: 'test.lookup',
    kind: 'http',
    name: '本机测试能力',
    description: '仅验证配置',
    enabled: true,
    risk: 'low',
    method: 'GET',
    timeoutMs: 1000,
    url: 'http://127.0.0.1:4321/test',
    secret: credential(),
    body: '{}',
  }
  await admin.call('/capabilities', cap)
  const view: State = await operator.call('/state')
  assert.ok(!view.models[0].baseUrl && !view.models[0].hasKey)
  const reduced = view.capabilities.find((c) => c.id === cap.id)!
  assert.equal(reduced.url, undefined)
  assert.equal(reduced.secret, undefined)
  assert.equal(reduced.body, undefined)
  const activated = await operator.call('/models/' + model.id + '/activate', {})
  assert.ok(!activated.baseUrl && !activated.hasKey)
  await operator.call('/agents', { ...view.agents[0], modelId: model.id })
  await operator.call('/policy', { ...view.policy, approval: 'all', minConfidence: 0.83 })
  await operator.call('/interruption', { ...view.interruption, threshold: 0.05, backchannels: ['我听到了'] })
  await operator.call('/auth/users', undefined, 403)
  await operator.call('/models', registered, 403)
  await operator.call('/models/' + model.id, { apiKey: credential() }, 403, 'PUT')
  await operator.call('/models/' + model.id, { baseUrl: 'http://127.0.0.1:4322/v1' }, 403, 'PUT')
  await operator.call('/models/' + model.id, undefined, 403, 'DELETE')
  await operator.call('/capabilities', { ...cap, url: 'http://127.0.0.1:4322/test' }, 403)
  await operator.call('/settings', { budget: 1 }, 403)
  const saved: State = await admin.call('/state')
  assert.equal(saved.models[0].baseUrl, registered.baseUrl)
  assert.ok(saved.models[0].hasKey && saved.models[0].active)
  assert.equal(saved.capabilities.find((c) => c.id === cap.id)?.url, cap.url)
  assert.equal(saved.agents[0].modelId, model.id)
  assert.equal(saved.policy.approval, 'all')
  assert.equal(saved.policy.minConfidence, 0.83)
  assert.equal(saved.interruption.threshold, 0.05)
  assert.deepEqual(saved.interruption.backchannels, ['我听到了'])
  const serialized = JSON.stringify(saved)
  assert.ok(!serialized.includes(registered.apiKey) && !serialized.includes(cap.secret))
})
