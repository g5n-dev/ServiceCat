import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import type { Capability, State } from '../shared.ts'

const change = '/entry-settings'
const activate = { action: 'rotate', agentId: 'mia' }
const text = '查一下昨天的订单'
const secret = (key: string) => ({ authorization: 'Bearer ' + key, 'content-type': 'application/json' })
async function request(baseUrl: string, key: string, body?: object, status = 200, path = '/messages') {
  const res = await fetch(baseUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: secret(key),
    body: JSON.stringify(body),
  })
  assert.equal(res.status, status, path)
  return res.json()
}

test('对外接入默认关闭，独立密钥只展示一次，重启重试不重复执行，轮换后无法续接旧会话', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const before = await admin.call(change)
  assert.equal(before.enabled, false)
  const base = before.baseUrl
  await request(base, 'disabled', { text }, 401)
  for (const client of [guest, await account('operator'), await account('agent')]) {
    await client.call(change, undefined, 403)
    await client.call(change, activate, 403)
  }
  await admin.call(change, { ...activate, agentId: 'missing' }, 400)
  const { key } = await admin.call(change, activate)
  const settings = await admin.call(change)
  assert.equal(settings.key, undefined)
  assert.equal(settings.agentId, 'mia')
  const live: State = await admin.call('/state')
  const mia = live.agents.find((a) => a.id === 'mia')!
  await admin.call('/agents', { ...mia, enabled: false }, 400)
  assert.ok(!JSON.stringify(live).includes(key))
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'webhook' }, 201)
  await request(base, key, { text, sessionId: id }, 404)
  await request(base, key, { text, agentId: 'mia' }, 400)
  await request(base, key, { text: 'x'.repeat(70000) }, 413)
  const body = { text, requestId: randomUUID() }
  const first = await request(base, key, body)
  assert.match(first.reply, /未发货/)
  assert.deepEqual(Object.keys(first).sort(), ['reply', 'sessionId'])
  const next = { text: '请查物流 SC20260519', sessionId: first.sessionId, requestId: randomUUID() }
  const second = await request(base, key, next)
  assert.equal(second.sessionId, first.sessionId)
  await reopenWorkspace()
  assert.deepEqual(await request(base, key, body), first)
  assert.deepEqual(await request(base, key, next), second)
  await request(base, key, { ...body, text: '换内容' }, 409)
  const state: State = await admin.call('/state')
  assert.equal(state.sessions.length, 2)
  assert.equal(state.tasks.length, 2)
  assert.ok(!JSON.stringify(state).includes(key))
  const renewed = await admin.call(change, activate)
  assert.notEqual(renewed.key, key)
  await request(base, key, body, 401)
  await request(base, renewed.key, next, 404)
  await request(base, renewed.key, undefined, 404, '/sessions/' + first.sessionId + '/messages')
  assert.deepEqual((await admin.call(change)).usage, { sessions: 1, turns: 2 })
  const direct = await request(base, renewed.key, body)
  assert.notEqual(direct.sessionId, first.sessionId)
  await admin.call(change, { action: 'disable' })
  await reopenWorkspace()
  await request(base, renewed.key, body, 401)
  assert.equal((await admin.call(change)).enabled, false)
})

test('两个实际工作区经 HTTP、MCP、A2A 和 OpenAI 兼容协议互调，租户密钥和审批范围隔离', async (t) => {
  const { admin, browser } = await environment(t)
  const slug = 'entry-test',
    password = randomUUID()
  await admin.call('/tenants', { name: '售后', slug, password }, 201)
  const shop = browser(false, slug)
  await shop.call('/auth/login', { name: 'admin', password })
  const { baseUrl, key } = await shop.call(change, activate)
  const root = await admin.call(change, activate)
  await request(baseUrl, root.key, { text }, 401)
  await request(root.baseUrl, key, { text }, 401)
  const cap: Capability = {
    id: 'partner',
    name: '售后',
    description: '',
    url: baseUrl + '/messages',
    timeoutMs: 5000,
    risk: 'medium',
    enabled: true,
    kind: 'http',
    method: 'POST',
    body: '{"text":"{{text}}"}',
    secret: key,
  }
  const trial = async (patch: Partial<Capability>) =>
    (
      await admin.call('/capabilities/test', {
        capability: { ...cap, ...patch },
        input: { text },
        confirm: true,
      })
    ).result
  assert.match((await trial({})).reply, /未发货/)
  const mcp = { url: baseUrl + '/mcp', secret: key }
  const { tools } = await admin.call('/mcp/discover', mcp)
  assert.deepEqual(
    tools.map((v: { name: string }) => v.name),
    ['servicecat_ask'],
  )
  const tool = await trial({
    ...mcp,
    kind: 'mcp',
    tool: tools[0].name,
    schema: JSON.stringify(tools[0].inputSchema),
  })
  assert.match(tool.reply, /未发货/)
  const found = await admin.call('/a2a/discover', { url: baseUrl + '/', secret: key })
  assert.equal(found.url, baseUrl + '/a2a')
  for (const a2aVersion of ['1.0', '0.3'] as const) {
    assert.match((await trial({ kind: 'a2a', url: found.url, a2aVersion })).text, /未发货/)
  }
  const model = {
    name: '售后',
    model: 'mia',
    provider: 'openai',
    baseUrl: baseUrl + '/v1',
    apiKey: key,
    active: false,
  }
  assert.deepEqual((await admin.call('/models/discover', model)).models, ['mia'])
  for (const stream of [true, false])
    assert.equal((await admin.call('/models/test', { ...model, stream })).ok, true)
  const delayed = await request(baseUrl, key, { text: '请取消昨天的订单' })
  const path = '/sessions/' + delayed.sessionId + '/messages'
  const snapshot = await request(baseUrl, key, undefined, 200, path)
  assert.equal(snapshot.messages.length, 2)
  assert.equal(snapshot.messages[1].text, delayed.reply)
  assert.equal(snapshot.after, snapshot.messages[1].id)
  const called: State = await shop.call('/state')
  assert.equal(called.sessions.length, 7)
  assert.equal(called.tasks.filter((x) => x.status === 'waiting_approval').length, 1)
  assert.ok(called.sessions.every((s) => s.channel === 'webhook' && s.agentId === 'mia'))
  const pending = called.tasks.find((t) => t.status === 'waiting_approval')!
  await shop.call('/tasks/' + pending.id + '/approve', {})
  const updated = await request(baseUrl, key, undefined, 200, path + '?after=' + snapshot.after)
  assert.equal(updated.messages.length, 1)
  assert.equal(updated.messages[0].turnId, snapshot.messages[0].id)
  assert.match(updated.messages[0].text, /取消/)
  assert.equal(updated.messages[0].model, undefined)
  assert.equal(updated.messages[0].input, undefined)
  assert.equal((await admin.call('/state')).sessions.length, 0)
  assert.ok(!JSON.stringify(called).includes(key))
  await admin.call('/tenants/' + slug, { enabled: false }, 200, 'PATCH')
  await request(baseUrl, key, { text }, 404)
  await admin.call('/tenants/' + slug, { enabled: true }, 200, 'PATCH')
  assert.equal((await request(baseUrl, key, undefined, 200, '/v1/models')).data[0].id, 'mia')
})

test('入口每租户限流，同一编号重试不耗新增轮次，超限不留空会话', async (t) => {
  const { admin } = await environment(t)
  const { baseUrl, key, limits } = await admin.call(change, activate)
  const first = { text: '你好', requestId: 'same' }
  const result = await request(baseUrl, key, first)
  let accepted = 1
  while (accepted < limits.perMinute + 10) {
    const r = await fetch(baseUrl + '/messages', {
      method: 'POST',
      headers: secret(key),
      body: JSON.stringify({ text: '你好', sessionId: result.sessionId }),
    })
    await r.json()
    if (r.status === 429) break
    assert.equal(r.status, 200)
    accepted++
  }
  assert.ok(accepted >= limits.perMinute && accepted < limits.perMinute + 10)
  assert.deepEqual(await request(baseUrl, key, first), result)
  assert.deepEqual((await admin.call(change)).usage, { sessions: 1, turns: accepted })
})

test('外部接入重试不能把重启后保留的半句当成完整答复，拉取记录仍能看到原轮片段', async (t) => {
  const env = await environment(t)
  const { baseUrl, key } = await env.admin.call(change, activate)
  const body = { text: '你好', requestId: randomUUID() }
  const { sessionId } = await request(baseUrl, key, body)
  const thread = env.store.getSession(sessionId)!
  const [input, draft] = thread.messages
  thread.pendingReply = { turnId: input.id, text: '稍候', startedAt: Date.now() }
  Object.assign(draft, { streaming: true, text: '尚未说完' })
  env.store.save(true)
  await env.reopenWorkspace()
  assert.deepEqual(await request(baseUrl, key, body), { sessionId, reply: '' })
  const { messages } = await request(baseUrl, key, undefined, 200, '/sessions/' + sessionId + '/messages')
  assert.equal(messages[1].turnId, input.id)
  assert.equal(messages[1].interrupted, true)
  assert.equal(messages[1].text, '尚未说完')
  assert.ok(messages.every((m: object) => !('caseInfo' in m)))
})
