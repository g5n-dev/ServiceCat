import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { resolveCapability, validateConnection } from '../server/connections.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { callTool, discoverA2A, discoverMCP, prepare, ToolError } from '../server/tools.ts'
import type { Capability, Connection, Session } from '../shared.ts'

const password = 'synthetic-password'
const username = '仓库'
const basic = Buffer.from(username + ':' + password).toString('base64')
const connection: Connection = {
  id: 'stock-api',
  name: '仓库接口',
  url: 'https://service.example/api/v1/',
  enabled: true,
  kind: 'http',
  auth: 'basic',
  username,
  secret: 'ciphertext',
}
const tool: Capability = {
  id: 'stock',
  name: '库存',
  description: '查询库存',
  risk: 'low',
  enabled: true,
  timeoutMs: 3000,
  kind: 'http',
  method: 'GET',
  connectionId: connection.id,
  url: '/items/{{orderId}}?q={{text}}',
}
const input = { orderId: 'X/Y', text: '蓝色 & 50%' }
const invoke = (cap: Capability, c?: Connection, token = password) =>
  callTool(cap, input, 'task-id', token, AbortSignal.timeout(3000), c)

async function fixture(t: TestContext) {
  const hits: { url: string; headers: IncomingHttpHeaders; method: string }[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = text ? JSON.parse(text) : {}
    hits.push({ url: req.url!, headers: req.headers, method: body.method ?? req.method! })
    res.setHeader('Content-Type', 'application/json')
    const reply = (data: unknown) => res.end(JSON.stringify(data))
    const rpc = (result: unknown) => reply({ jsonrpc: '2.0', id: body.id, result })
    const echo = req.headers.authorization || req.headers['x-api-key'] || 'anonymous'
    if (req.url === '/mcp') {
      if (body.method === 'initialize') rpc({ protocolVersion: '2025-06-18' })
      else if (body.method === 'notifications/initialized') res.end()
      else if (body.method === 'tools/list') rpc({ tools: [{ name: 'lookup', description: echo }] })
      else rpc({ structuredContent: { message: echo } })
    } else if (req.url === '/rpc' && req.method === 'GET') {
      reply({
        name: '库存',
        description: echo,
        supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: root + '/rpc' }],
      })
    } else if (req.url === '/rpc') {
      rpc({ message: { role: 'ROLE_AGENT', parts: [{ text: echo }] } })
    } else {
      reply({
        message: '库存信息',
        echo,
        ...(echo === 'Basic ' + basic && { [basic]: [password, { raw: basic }] }),
      })
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const root = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { root, hits }
}

test('连接展开保持能力原值、参数编码和基路径，模板值不能改变目标路径范围', () => {
  const state = seed(false)
  state.connections = [connection]
  const cap = resolveCapability(state, tool)
  assert.equal(cap.url, connection.url + 'items/{{orderId}}?q={{text}}')
  assert.equal(cap.connectionId, connection.id)
  assert.equal(cap.secret, connection.secret)
  assert.equal(tool.secret, undefined)
  const { url } = prepare(cap, input)
  assert.equal(url.pathname, '/api/v1/items/X%2FY')
  assert.equal(url.searchParams.get('q'), input.text)
  for (const relative of ['', '?status=1', 'items', '/items']) {
    const next = resolveCapability(state, { ...tool, url: relative })
    assert.equal(next.url, connection.url + relative.replace(/^\//, ''))
  }
  for (const relative of [
    'https://other.example',
    '//other.example',
    '\\other.example',
    '../outside',
    '/../outside',
    '%2e%2e/outside',
    '%252e%252e/outside',
    '/inside#fragment',
  ]) {
    assert.throws(() => resolveCapability(state, { ...tool, url: relative }), ToolError, relative)
  }
  for (const orderId of ['..', '.', '../outside', '%2e%2e', '..\\outside', '%252e%252e']) {
    assert.throws(() => prepare(cap, { ...input, orderId }), ToolError, orderId)
  }
  for (const kind of ['a2a', 'mcp'] as const) {
    state.connections = [{ ...connection, kind }]
    assert.throws(() => resolveCapability(state, { ...tool, kind }), /固定地址/)
    assert.equal(resolveCapability(state, { ...tool, kind, url: '' }).url, connection.url)
    assert.throws(() => resolveCapability(state, { ...tool, url: '' }), /不匹配/)
  }
  state.connections = [{ ...connection, enabled: false }]
  assert.throws(() => resolveCapability(state, tool), /停用/)
  state.connections = []
  assert.throws(() => resolveCapability(state, tool), /不存在/)
})

test('拒绝动态基地址、无效认证和会覆盖协议或传输语义的自定义请求头', () => {
  for (const url of [
    'http://example.test',
    'https://u:p@example.test',
    'https://example.test/#anchor',
    'https://example.test?q=1',
    'https://example.test/{{text}}',
    'https://example.test/a/../b',
  ])
    assert.throws(() => validateConnection({ ...connection, url }), ToolError, url)
  for (const bad of ['', 'u:p', 'a\nb'])
    assert.throws(() => validateConnection({ ...connection, username: bad }), /用户名/)
  for (const header of [
    '',
    'API Key',
    'Host',
    'authorization',
    'cOnNeCtiOn',
    'Cookie',
    'Content-Type',
    'Content_Length',
    'Transfer-Encoding',
    'Idempotency-Key',
    'MCP-Session-Id',
    'A2A-Version',
    'X-Forwarded-For',
    'Proxy-Authorization',
    'Sec-Fetch-Mode',
  ])
    assert.throws(() => validateConnection({ ...connection, auth: 'header', header }), /认证头/, header)
  validateConnection({ ...connection, auth: 'header', header: 'X-API-Key' })
})

test('HTTP 四种认证、幂等标识和回显脱敏，拒绝无绑定或跨地址的直接调用', async (t) => {
  const { root, hits } = await fixture(t)
  const state = seed(false)
  for (const auth of ['basic', 'none', 'header', 'bearer'] as const) {
    const c = { ...connection, url: root + '/v1', auth, header: 'X-API-Key' }
    state.connections = [c]
    const resolved = resolveCapability(state, tool)
    const data = await invoke(resolved, c)
    const { headers, url } = hits.at(-1)!
    assert.equal(
      headers.authorization,
      auth === 'basic' ? 'Basic ' + basic : auth === 'bearer' ? 'Bearer ' + password : undefined,
    )
    assert.equal(headers['x-api-key'], auth === 'header' ? password : undefined)
    assert.equal(headers['idempotency-key'], 'task-id')
    assert.equal(new URL(url, root).pathname, '/v1/items/X%2FY')
    assert.ok(!JSON.stringify(data).includes(password))
    assert.ok(!JSON.stringify(data).includes(basic))
    if (auth === 'basic')
      assert.deepEqual(data, {
        message: '库存信息',
        echo: 'Basic [已隐藏]',
        '[已隐藏]': ['[已隐藏]', { raw: '[已隐藏]' }],
      })
    if (auth === 'none') assert.equal(resolved.secret, undefined)
    await assert.rejects(invoke(resolved), /连接不可用/)
    await assert.rejects(invoke({ ...resolved, url: root + '/v10/test' }, c), /超出连接范围/)
    await assert.rejects(invoke({ ...resolved, url: root + '/v1/test' }, connection), /超出连接范围/)
  }
  assert.equal(hits.length, 4)
})

test('MCP 和 A2A 发现与调用共用认证，结果已脱敏，固定端点以外不转发凭据', async (t) => {
  const { root, hits } = await fixture(t)
  const state = seed(false)
  const mcp: Connection = {
    ...connection,
    kind: 'mcp',
    url: root + '/mcp',
    auth: 'header',
    header: 'X-API-Key',
  }
  const a2a: Connection = { ...connection, kind: 'a2a', id: 'a2a', url: root + '/rpc' }
  state.connections = [mcp, a2a]
  const tools = await discoverMCP(mcp.url, password, mcp)
  assert.equal(tools[0].description, '[已隐藏]')
  const m = resolveCapability(state, { ...tool, kind: 'mcp', url: '', tool: 'lookup' })
  assert.deepEqual(await invoke(m, mcp), { message: '[已隐藏]' })
  const card = await discoverA2A(a2a.url, password, a2a)
  assert.equal(card.description, 'Basic [已隐藏]')
  const a = resolveCapability(state, { ...tool, kind: 'a2a', url: '', connectionId: a2a.id })
  assert.deepEqual(await invoke(a, a2a), { text: 'Basic [已隐藏]' })
  await assert.rejects(discoverMCP(root + '/rpc', password, mcp), /超出连接范围/)
  await assert.rejects(discoverA2A(root + '/mcp', password, a2a), /超出连接范围/)
  assert.deepEqual(
    hits.map((h) => h.method),
    [
      'initialize',
      'notifications/initialized',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/call',
      'GET',
      'SendMessage',
    ],
  )
  for (const h of hits) {
    if (h.url === '/mcp') assert.equal(h.headers['x-api-key'], password)
    else assert.equal(h.headers.authorization, 'Basic ' + basic)
  }
})

test('调度器使用连接凭据，沙盒校验路径但不解密，连接变更使旧审批失效', async (t) => {
  const { root, hits } = await fixture(t)
  const state = seed(false)
  const c = { ...connection, url: root + '/v1' }
  state.connections = [c]
  const cap = { ...tool, url: 'items/{{text}}' }
  state.capabilities.push(cap)
  state.agents[0].capabilityIds.push(cap.id)
  state.rules.push({
    id: 'stock.query',
    name: '库存',
    type: 'stock.query',
    capabilityId: cap.id,
    keywords: ['库存'],
    risk: 'low',
    enabled: true,
    priority: 100,
  })
  const s: Session = {
    id: 's',
    name: '测试',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    intents: [],
  }
  const mock: Session = {
    ...s,
    id: 'mock',
    messages: [],
    intents: [],
    simulation: {
      delayMs: 0,
      fail: false,
      sandbox: { tools: { stock: { kind: 'success', result: { message: '模拟库存' } } } },
    },
  }
  state.sessions.push(s, mock)
  const keys: string[] = []
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt(key) {
      keys.push(key)
      return password
    },
    generate: async () => assert.fail('unexpected model'),
  })
  t.after(() => runtime.close())
  await runtime.send(mock.id, '查库存')
  assert.equal(mock.messages.at(-1)?.text, '模拟库存')
  cap.url = 'items/{{missing}}'
  await runtime.send(mock.id, '查库存')
  assert.match(state.tasks[0].error!, /缺少参数/)
  assert.deepEqual(keys, [])
  assert.equal(hits.length, 0)
  cap.url = 'items/{{text}}'
  await runtime.send(s.id, '查库存')
  assert.deepEqual(keys, ['ciphertext'])
  assert.equal(hits[0].headers.authorization, 'Basic ' + basic)
  assert.equal(s.messages.at(-1)?.text, '库存信息')
  cap.method = 'POST'
  for (const edit of [
    { url: root + '/v2' },
    { username: '新用户' },
    { secret: '新密文' },
    { enabled: false },
  ]) {
    await runtime.send(s.id, '查库存')
    const job = state.tasks[0]
    assert.equal(job.status, 'waiting_approval')
    state.connections = [{ ...c, ...edit }]
    runtime.task(job.id, 'approve')
    await tick()
    assert.equal(job.status, 'failed')
    assert.match(job.error!, /配置或授权已变更/)
    state.connections = [c]
  }
  assert.deepEqual(keys, ['ciphertext'])
  assert.equal(hits.length, 1)
  assert.ok(!JSON.stringify(state).includes(password))
  assert.ok(!JSON.stringify(state).includes(basic))
})
