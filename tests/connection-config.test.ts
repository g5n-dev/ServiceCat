import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { defaultAutomation, type InspectionPreview } from '../qualityConfig.ts'
import type { Capability, Connection, State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

async function setup(t: TestContext) {
  const env = await environment(t)
  const hits: { url: string; key?: string | string[]; auth?: string }[] = []
  const peer = createServer((req, res) => {
    hits.push({ url: req.url!, key: req.headers['x-shop-key'], auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"message":"本机响应"}')
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(async () => {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  })
  const url = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/store'
  const connection: Connection = {
    id: 'shop',
    name: '门店',
    kind: 'http',
    enabled: true,
    auth: 'header',
    header: 'X-Shop-Key',
    url,
  }
  const cap: Capability = {
    id: 'stock',
    name: '库存',
    kind: 'http',
    connectionId: 'shop',
    risk: 'low',
    description: '',
    enabled: true,
    method: 'GET',
    timeoutMs: 2500,
    url: '/lookup',
    body: '{}',
  }
  const read = async (): Promise<State> => env.admin.call('/state')
  return { env, connection, cap, hits, read }
}

test('连接器仅管理员可见和维护，密文跨重启保留，绑定能力时去掉原独立令牌，解绑后不能复活', async (t) => {
  const { env, connection, cap, hits, read } = await setup(t)
  const { admin, account, guest } = env
  const key = credential(),
    original = credential()
  const op = await account('operator')
  const agent = await account('agent')
  const stream = await op.events()
  try {
    await stream.read()
    await admin.call('/connections', { ...connection, secret: key })
    const change = await stream.read()
    assert.ok(!JSON.stringify(change).includes(connection.url))
    assert.ok(!JSON.stringify(change).includes(key))
    for (const user of [op, agent, guest]) {
      assert.equal((await user.call('/state')).connections, undefined)
      await user.call('/connections', connection, 403)
      await user.call('/connections/shop', undefined, 403, 'DELETE')
    }
  } finally {
    await stream.cancel()
  }
  const cipher = env.store.state.connections![0].secret!
  assert.ok(cipher && cipher !== key)
  await admin.call('/connections', { ...connection, name: '门店改名' })
  assert.equal(env.store.state.connections![0].secret, cipher)
  const standalone = { ...cap, connectionId: undefined, url: connection.url + '/old' }
  await admin.call('/capabilities', { ...standalone, secret: original })
  await admin.call('/capabilities', cap)
  assert.equal(env.store.state.capabilities.find((c) => c.id === cap.id)?.secret, undefined)
  await env.reopenWorkspace()
  const view = await read()
  assert.equal(view.connections![0].hasSecret, true)
  for (const secret of [cipher, key, original]) assert.ok(!JSON.stringify(view).includes(secret))
  const probe = (capability: Capability) =>
    admin.call('/capabilities/test', { capability, input: {}, confirm: true })
  await probe(cap)
  await admin.call('/capabilities', standalone)
  await admin.call('/connections/shop', undefined, 200, 'DELETE')
  await probe(standalone)
  assert.deepEqual(hits, [
    { url: '/store/lookup', key, auth: undefined },
    { url: '/store/old', key: undefined, auth: undefined },
  ])
})

test('拒绝连接器凭据跨端点复用、覆盖认证或失效引用，错误配置不触发网络请求', async (t) => {
  const { env, cap, connection, hits, read } = await setup(t)
  const { call } = env.admin
  await call('/connections', connection, 400)
  await call('/connections', { ...connection, secret: credential() })
  await call('/capabilities', cap)
  const before = await read()
  for (const patch of [
    { url: connection.url + '/new' },
    { kind: 'mcp', secret: credential() },
    { header: 'X-Another' },
    { auth: 'bearer' },
    { clearSecret: true },
    { auth: 'none', secret: credential() },
  ])
    await call('/connections', { ...connection, ...patch }, 400)
  await call('/connections/shop', undefined, 400, 'DELETE')
  for (const patch of [
    { url: connection.url },
    { url: '//invalid' },
    { connectionId: 'missing' },
    { kind: 'a2a', url: '' },
    { secret: credential() },
  ]) {
    const capability = { ...cap, ...patch }
    await call('/capabilities', capability, 400)
    await call('/capabilities/test', { capability, confirm: true, input: {} }, 400)
  }
  for (const path of ['/mcp/discover', '/a2a/discover'])
    await call(path, { connectionId: connection.id, url: connection.url }, 400)
  assert.deepEqual(await read(), before)
  await call('/connections', { ...connection, enabled: false })
  await call('/capabilities/test', { capability: cap, confirm: true, input: {} }, 400)
  await call('/capabilities', { ...cap, id: 'second' }, 400)
  assert.deepEqual(hits, [])
})

test('试调和评估在缺项、畸形配置或参数错误时都不回落到真实调用，正式记录经重启保持不变', async (t) => {
  const { env, cap, connection, hits, read } = await setup(t)
  const { call } = env.admin
  await call('/connections', { ...connection, secret: credential() })
  const probe = { capability: cap, input: { text: '测试' }, confirm: true }
  const sandbox = { tools: { stock: { kind: 'success', result: { count: 32 } } } }
  for (const kind of ['http', 'mcp', 'a2a']) {
    const capability =
      kind === 'http'
        ? cap
        : { ...cap, kind, tool: 'query', body: '', url: connection.url, connectionId: undefined }
    const result = await call('/capabilities/test', { ...probe, capability, confirm: false, sandbox })
    assert.equal(result.sandbox, true)
    assert.deepEqual(result.result, { count: 32 })
  }
  for (const invalid of [
    false,
    null,
    {},
    { tools: {}, fallback: true },
    { tools: { stock: { kind: 'success' } } },
    { tools: { stock: { kind: 'live' } } },
    { tools: { stock: { kind: 'success', result: '字'.repeat(23000) } } },
  ]) {
    await call('/capabilities/test', { ...probe, sandbox: invalid }, 400)
    await call('/evaluations/run', { sandbox: invalid }, 400)
    await call(
      '/sessions',
      { agentId: 'mia', simulation: { delayMs: 0, fail: false, sandbox: invalid } },
      400,
    )
  }
  await call('/sessions', { agentId: 'mia', sandbox }, 400)
  await env.guest.call('/sessions', { simulation: { delayMs: 0, fail: false, sandbox } }, 400)
  const capability = { ...cap, body: '{"q":"{{text}}"}', schema: '{"type":"object","required":["orderId"]}' }
  await call('/capabilities/test', { ...probe, capability, sandbox }, 400)
  await call('/capabilities', capability)
  const current = await read()
  const agent = current.agents[0]
  await call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap.id] })
  await call('/rules', { ...current.rules.find((r) => r.type === 'order.query'), capabilityId: cap.id })
  await call('/evaluations', {
    id: 'sample',
    text: '查询订单 SC20260518',
    expected: 'order.query',
    agentId: agent.id,
  })
  await call('/evaluations/run', {})
  const before = await read()
  const rows = await call('/evaluations/run', { sandbox: { tools: {} } })
  const row = rows.find((r: { id: string }) => r.id === 'sample')
  assert.equal(row.passed, false)
  assert.equal(row.steps[0].status, 'failed')
  assert.match(row.steps[0].error, /Schema/)
  await env.reopenWorkspace()
  const after = await read()
  for (const key of ['evaluations', 'versions', 'tasks', 'sessions', 'events'] as const)
    assert.deepEqual(after[key], before[key])
  assert.deepEqual(hits, [])
})

test('隐式对话模型在批量评估与仿真使用同一规则，现有真实会话拒绝通过消息切换到沙盒', async (t) => {
  const { env, connection, hits, read } = await setup(t)
  const { call } = env.admin
  const text = '你喜欢什么颜色'
  const chat = { id: 'chat-test', text, agentId: 'mia', expected: 'unknown' }
  await call(
    '/models',
    {
      name: '临时模型',
      provider: 'openai',
      model: 'local',
      baseUrl: connection.url,
      stream: false,
      active: true,
    },
    201,
  )
  await call('/evaluations', chat)
  const live = await call('/sessions', { agentId: 'mia' }, 201)
  for (const sandbox of [{ tools: {} }, { tools: {}, model: '蓝色' }]) {
    const simulation = { delayMs: 0, fail: false, sandbox }
    await call('/sessions/' + live.id + '/messages', { text, simulation }, 400)
    const session = await call('/sessions', { agentId: 'mia', simulation }, 201)
    await call('/sessions/' + session.id + '/messages', { text })
    const result = await call('/evaluations/run', { sandbox })
    const row = result.find((r: { id: string }) => r.id === chat.id)
    assert.equal(row.passed, !!sandbox.model)
    assert.equal(row.steps.length, 1)
    assert.equal(row.steps[0].capabilityId, '$model')
    const latest = (await read()).sessions.find((s) => s.id === session.id)!.messages.at(-1)!
    assert.ok(latest.text.includes(row.steps[0].result ?? row.steps[0].error))
  }
  const sessions = (await read()).sessions
  assert.equal(sessions.find((s) => s.id === live.id)?.messages.length, 0)
  // All three sessions must expose the same failed tool outcome to a reviewer.
  // Only the unsandboxed one should enter automatic quality sampling.
  for (const session of sessions)
    await call('/sessions/' + session.id + '/messages', { text: '查订单 SC404404' })
  assert.equal((await read()).tasks.filter((t) => t.status === 'failed').length, 3)
  const inspection: InspectionPreview = await call('/quality/automation/preview', {
    config: { ...defaultAutomation, inspect: true, sampleRate: 100, rules: ['failure'] },
  })
  assert.equal(inspection.eligible, 1)
  assert.deepEqual(
    inspection.hits.map((h) => h.sessionId),
    [live.id],
  )
  assert.deepEqual(hits, [])
})
