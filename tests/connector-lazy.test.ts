import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { callTool, prepare } from '../server/tools.ts'
import type { Capability } from '../shared.ts'
import { environment, credential } from './httpFixture.ts'

test('无需 Schema 或已撤销的调用不加载校验引擎', async () => {
  const require = createRequire(import.meta.url)
  const cap: Capability = {
    id: 'query',
    name: '查询',
    description: '',
    kind: 'http',
    url: 'https://example.org',
    method: 'GET',
    timeoutMs: 1000,
    risk: 'low',
    enabled: true,
  }
  prepare(cap, {})
  await assert.rejects(
    callTool({ ...cap, schema: '{"type":"object"}' }, {}, 'cancelled', '', AbortSignal.abort()),
    { name: 'AbortError' },
  )
  for (const library of ['ajv', 'ajv-formats']) assert.ok(!require.cache[require.resolve(library)])
  prepare({ ...cap, schema: '{"type":"object"}' }, {})
  for (const library of ['ajv', 'ajv-formats']) assert.ok(require.cache[require.resolve(library)])
})

test('MCP 按页发现只取一页，分页标识绑定凭据、会话与调用方，旧调用兼容', async (t) => {
  const { admin, account } = await environment(t)
  const session = credential()
  const methods: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const buf of req) body += buf
    const { method, id, params } = JSON.parse(body)
    methods.push(method)
    res.setHeader('content-type', 'application/json')
    const send = (result: unknown) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', session)
      send({ protocolVersion: '2025-06-18', capabilities: { tools: {} } })
      return
    }
    assert.equal(req.headers['mcp-session-id'], session)
    assert.equal(req.headers['mcp-protocol-version'], '2025-06-18')
    if (method === 'notifications/initialized') res.end()
    else if (params.cursor === 'next') send({ tools: [{ name: 'two' }] })
    else send({ tools: [{ name: 'one' }], nextCursor: 'next' })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const endpoint = '/mcp/discover'
  const body = { url: 'http://127.0.0.1:' + addr.port + '/mcp', secret: credential() }
  const first = await admin.call(endpoint, { ...body, paged: true })
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list'])
  assert.equal(first.tools.length, 1)
  assert.equal(first.tools[0].name, 'one')
  assert.ok(first.nextPageToken && !first.nextPageToken.includes(session))
  const next = { ...body, paged: true, pageToken: first.nextPageToken }
  await admin.call(endpoint, { ...next, secret: credential() }, 400)
  await admin.call(endpoint, { ...next, url: body.url + '/else' }, 400)
  const op = await account('operator')
  await op.call(endpoint, next, 403)
  assert.equal(methods.length, 3)
  const second = await admin.call(endpoint, next)
  assert.equal(second.tools.length, 1)
  assert.equal(second.tools[0].name, 'two')
  assert.equal(second.nextPageToken, undefined)
  assert.equal(methods.length, 4)
  assert.equal((await admin.call(endpoint, body)).tools.length, 2)
})
