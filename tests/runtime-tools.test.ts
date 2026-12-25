import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import type { Capability, Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'
import { discoverMCP, prepare } from '../server/tools.ts'

async function fixture(handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const state = seed(false)
  const cap: Capability = {
    id: 'lookup',
    name: '检索服务',
    kind: 'http',
    enabled: true,
    description: '检索商品',
    risk: 'low',
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/search',
    method: 'GET',
    timeoutMs: 3000,
    body: '{"q":"{{text}}"}',
    secret: 'cipher',
  }
  state.agents[0].capabilityIds.push(cap.id)
  state.capabilities.push(cap)
  state.rules.push({
    type: 'product.lookup',
    id: 'r',
    name: '检索商品',
    enabled: true,
    risk: 'low',
    priority: 100,
    capabilityId: cap.id,
    keywords: ['检索'],
  })
  const session: Session = {
    id: 's',
    name: 'T',
    agentId: 'mia',
    status: 'active',
    channel: 'chat',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  const runtime = createRuntime({
    state,
    emit() {},
    save() {},
    decrypt: (k) => {
      assert.equal(k, 'cipher')
      return 'synthetic-key'
    },
    generate: async () => {
      throw new Error('unexpected')
    },
  })
  return {
    state,
    cap,
    session,
    runtime,
    close() {
      runtime.close()
      server.closeAllConnections()
      server.close()
    },
  }
}

async function waitFor(check: () => boolean) {
  const end = Date.now() + 2500
  while (!check()) {
    if (Date.now() > end) throw new Error('任务未按时完成')
    await delay(5)
  }
}

test('local HTTP GET encodes untrusted text, validates schema, retries with the same key and strips echoed credentials', async (t) => {
  const keys: string[] = []
  const text = '检索 "A" & 100%'
  const { state, cap, runtime, close } = await fixture((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-key')
    assert.equal(new URL(req.url!, 'http://local').searchParams.get('q'), text)
    keys.push(req.headers['idempotency-key'] as string)
    if (keys.length === 1) {
      res.writeHead(503)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: '商品已找到', debug: req.headers.authorization }))
  })
  t.after(close)
  cap.schema = JSON.stringify({
    type: 'object',
    required: ['q'],
    properties: { q: { type: 'string' } },
    additionalProperties: false,
  })
  await runtime.send('s', text)
  assert.equal(state.tasks[0].status, 'completed')
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
  assert.doesNotMatch(JSON.stringify(state), /synthetic-key/)
  cap.body = '{"bad":"x"}'
  await runtime.send('s', '检索商品')
  assert.equal(state.tasks[0].status, 'failed')
  assert.equal(keys.length, 2)
})

test('a low-risk POST still requires approval, never replays an uncertain request and rejects destination drift', async (t) => {
  let calls = 0
  const { state, cap, runtime, close } = await fixture((req, res) => {
    calls++
    assert.equal(req.method, 'POST')
    res.writeHead(503)
    res.end()
  })
  t.after(close)
  cap.method = 'POST'
  const input = '检索测试'
  runtime.partial('s', input)
  await runtime.send('s', input)
  const job = state.tasks[0]
  assert.equal(calls, 0)
  assert.equal(job.status, 'waiting_approval')
  runtime.task(job.id, 'approve')
  await waitFor(() => job.status === 'uncertain')
  assert.throws(() => runtime.task(job.id, 'retry'))
  assert.equal(calls, 1)
  await runtime.send('s', input)
  cap.url += '/changed'
  runtime.task(state.tasks[0].id, 'approve')
  await waitFor(() => state.tasks[0].status === 'failed')
  assert.equal(calls, 1)
})

test('MCP tool discovery and invocation negotiate a session, support SSE envelopes and require approval', async (t) => {
  const methods: string[] = []
  const { state, cap, runtime, close } = await fixture(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const msg = JSON.parse(body)
    methods.push(msg.method)
    assert.equal(req.headers.authorization, 'Bearer synthetic-key')
    const payload = (result: unknown) => JSON.stringify({ id: msg.id, jsonrpc: '2.0', result })
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': 'local' })
      res.end(payload({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} } }))
      return
    }
    assert.equal(req.headers['mcp-session-id'], 'local')
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(payload({ tools: [{ name: 'search', description: '检索' }] }))
      return
    }
    assert.equal(msg.method, 'tools/call')
    assert.equal(msg.params.name, 'search')
    assert.deepEqual(msg.params.arguments, { q: '检索商品' })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      'event: message\ndata: ' + payload({ structuredContent: { message: '找到了 5 条记录' } }) + '\n\n',
    )
    res.end()
  })
  t.after(close)
  cap.kind = 'mcp'
  cap.tool = 'search'
  const items = await discoverMCP(cap.url!, 'synthetic-key')
  assert.equal(items[0].name, 'search')
  await runtime.send('s', '检索商品')
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  assert.equal(methods.length, 3)
  runtime.task(job.id, 'approve')
  await waitFor(() => job.status === 'completed')
  assert.deepEqual(job.result, { message: '找到了 5 条记录' })
  assert.equal(methods.at(-1), 'tools/call')
})

test('invalid endpoints and missing substitutions are rejected before dispatch', () => {
  const cap: Capability = {
    id: 'tool',
    name: '检索',
    description: '',
    kind: 'http',
    url: 'https://{{text}}/service',
    method: 'GET',
    risk: 'low',
    enabled: true,
    timeoutMs: 200,
  }
  assert.throws(() => prepare(cap, { text: 'localhost' }))
  cap.url = 'http://example.test/service'
  assert.throws(() => prepare(cap, {}))
  cap.url = 'https://example.test/service/{{orderId}}'
  assert.throws(() => prepare(cap, {}))
})

test('MCP 握手期间撤回能力授权，不能发送尚未出站的工具请求', async (t) => {
  const methods: string[] = []
  const { state, cap, runtime, close } = await fixture(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const { id, method } = JSON.parse(body)
    methods.push(method)
    if (method === 'notifications/initialized') {
      state.agents[0].capabilityIds = state.agents[0].capabilityIds.filter((c) => c !== cap.id)
      res.writeHead(202).end()
      return
    }
    const result =
      method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
        : { structuredContent: { message: '不应调用' } }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ id, jsonrpc: '2.0', result }))
  })
  t.after(close)
  cap.kind = 'mcp'
  cap.tool = 'search'
  await runtime.send('s', '检索商品')
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  runtime.task(job.id, 'approve')
  await waitFor(() => ['completed', 'failed', 'uncertain'].includes(job.status))
  assert.deepEqual(methods, ['initialize', 'notifications/initialized'])
  assert.equal(job.status, 'failed')
  assert.match(job.error!, /配置或授权已变更/)
  assert.equal(job.result, undefined)
})
