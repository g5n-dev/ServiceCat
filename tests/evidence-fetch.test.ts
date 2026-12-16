import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import type { Capability } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

const route = '/evidence/fetch'
const capabilityId = 'logs.read'
async function fixture(t: TestContext, respond: RequestListener) {
  const env = await environment(t)
  const peer = createServer(respond).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(async () => {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  })
  const url = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port
  const cap: Capability = {
    id: capabilityId,
    kind: 'http',
    name: '日志',
    description: '',
    enabled: true,
    url: url + '/logs',
    method: 'GET',
    timeoutMs: 3000,
    risk: 'low',
  }
  return { env, url, cap, peer }
}

test('管理员只读导出遵循连接范围、模板与认证，完整取回并递归去掉密钥，预览不落库', async (t) => {
  const secret = credential()
  const other = credential()
  const calls: unknown[] = []
  const { env, cap, url } = await fixture(t, (req, res) => {
    calls.push([req.method, req.url, req.headers['x-eval-key']])
    const rows = Array.from({ length: 9 }, (_, n) => ({
      sampleId: 's' + n,
      userText: '问' + n,
      reply: '答' + n,
      firstTokenMs: 100 + n,
      apiKey: other,
      metadata: { access_token: other, echo: secret, list: [{ password: other, authorization: other }] },
    }))
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ rows, secret: other }))
  })
  const { admin } = env
  const connection = {
    id: 'export',
    name: '平台',
    kind: 'http',
    enabled: true,
    url: url + '/base',
    auth: 'header',
    header: 'X-Eval-Key',
  }
  await admin.call('/connections', { ...connection, secret })
  await admin.call('/capabilities', {
    ...cap,
    connectionId: connection.id,
    url: 'logs/{{day}}',
    body: '{"page":"{{page}}"}',
    schema: '{"required":["page"],"properties":{"page":{"pattern":"^[0-9]+$"}}}',
  })
  await env.reopenWorkspace()
  const before = await admin.call('/evidence')
  for (const params of [{ day: '..', page: '2' }, { day: 'today', page: 'no' }, { page: '1' }])
    await admin.call(route, { capabilityId, params }, 400)
  const request = { capabilityId, params: { day: 'today', page: '2' } }
  const result = await admin.call(route, request)
  assert.deepEqual(Object.keys(result), ['content'])
  assert.ok(!result.content.includes(secret) && !result.content.includes(other))
  assert.equal(JSON.parse(result.content).rows[8].reply, '答8')
  const preview = await admin.call('/evidence/preview', { run: '预览', content: result.content })
  assert.equal(preview.total, 9)
  assert.equal(preview.rows[0].firstTokenMs, 100)
  assert.deepEqual(await admin.call('/evidence'), before)
  await admin.call('/connections', { ...connection, enabled: false })
  await admin.call(route, request, 400)
  assert.deepEqual(calls, [['GET', '/base/logs/today?page=2', secret]])
})

test('禁止越权、跨租户、草稿地址、方法覆盖、写入或需审批能力，拒绝前不发请求', async (t) => {
  let calls = 0
  const { env, cap } = await fixture(t, (_req, res) => {
    calls++
    res.end('[]')
  })
  const { admin, guest, account, browser } = env
  await admin.call('/capabilities', cap)
  for (const actor of [guest, await account('operator'), await account('agent')])
    await actor.call(route, { capabilityId }, 403)
  const slug = 'logs-two'
  const password = credential()
  await admin.call('/tenants', { slug, name: '测试', password }, 201)
  const other = browser(false, slug)
  await other.call('/auth/login', { name: 'admin', password })
  await other.call(route, { capabilityId }, 400)
  for (const extra of [
    { url: cap.url },
    { method: 'POST' },
    { capability: cap },
    { capabilityId: 'order.query' },
    ...[
      { next: cap.url },
      { url: 'local' },
      { _method: 'PUT' },
      { token: 'test' },
      { query: 42 },
      { q: 'x'.repeat(1025) },
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['q' + i, ''])),
    ].map((params) => ({ params })),
  ])
    await admin.call(route, { capabilityId, ...extra }, 400)
  for (const patch of [
    { url: cap.url + '?_method=DELETE' },
    { body: '{"X-HTTP-Method-Override":"PUT"}' },
    { enabled: false },
    { method: 'POST' },
    { kind: 'mcp', tool: 'lookup' },
    { risk: 'medium' },
    { id: 'orders.delete' },
  ]) {
    const draft = { ...cap, ...patch }
    await admin.call('/capabilities', draft)
    await admin.call(route, { capabilityId: draft.id }, 400)
  }
  await admin.call('/capabilities', cap)
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  assert.match((await admin.call(route, { capabilityId }, 400)).error, /审批/)
  assert.equal(calls, 0)
})

test('独立 Bearer 的 CSV 与 NDJSON 均可预览，保留多行回复，清除凭据和日志前缀', async (t) => {
  const secret = credential(),
    hidden = credential()
  const calls: unknown[] = []
  const { env, cap } = await fixture(t, (req, res) => {
    calls.push([req.method, req.headers.authorization])
    if (req.url?.includes('csv'))
      res
        .writeHead(200, { 'content-type': 'text/csv' })
        .end(
          'sampleId,reply,API_Key,extra\r\na,"甲,乙\n丙",' +
            hidden +
            ',' +
            secret +
            '\r\nb,答,' +
            hidden +
            ',ok',
        )
    else
      res
        .writeHead(200, { 'content-type': 'application/x-ndjson' })
        .end(
          ['a', 'b']
            .map(
              (sampleId) =>
                'INFO ' +
                hidden +
                ' ' +
                JSON.stringify({ sampleId, reply: '日志', accessToken: hidden, echo: 'Bearer ' + secret }),
            )
            .join('\n'),
        )
  })
  await env.admin.call('/capabilities', { ...cap, secret })
  for (const format of ['csv', 'jsonl']) {
    const { content } = await env.admin.call(route, { capabilityId, params: { format } })
    assert.ok(!content.includes(secret) && !content.includes(hidden))
    const preview = await env.admin.call('/evidence/preview', { run: '临时', content })
    assert.equal(preview.total, 2)
    assert.equal(preview.rows[0].reply, format === 'csv' ? '甲,乙\n丙' : '日志')
  }
  assert.deepEqual(calls, [
    ['GET', 'Bearer ' + secret],
    ['GET', 'Bearer ' + secret],
  ])
})

test('拒绝跳转、超限、空响应、超时与格式错误，不回显原始错误文本或自动重试', async (t) => {
  const hidden = credential()
  const calls: string[] = []
  const { env, cap } = await fixture(t, (req, res) => {
    const kind = req.url!.split('=')[1]
    calls.push(kind)
    if (kind === 'jump') res.writeHead(302, { location: '/logs?kind=target' }).end()
    else if (kind === 'large') res.end('a'.repeat(262145))
    else if (kind === 'empty') res.writeHead(204).end()
    else if (kind !== 'slow') res.end('{"sampleId":"' + hidden)
  })
  await env.admin.call('/capabilities', { ...cap, timeoutMs: 500 })
  const cases = ['jump', 'large', 'empty', 'invalid', 'slow']
  for (const kind of cases) {
    const result = await env.admin.call(route, { capabilityId, params: { kind } }, 400)
    assert.ok(!JSON.stringify(result).includes(hidden))
    if (kind === 'large') assert.match(result.error, /256 KiB/)
    if (kind === 'slow') assert.match(result.error, /超时/)
  }
  assert.deepEqual(calls, cases)
})

test('取数尚未完成时撤销能力或登录失效，不再返回迟到的正文', async (t) => {
  const { env, cap, peer } = await fixture(t, () => {})
  const { admin } = env
  for (const action of ['disable', 'logout']) {
    await admin.call('/capabilities', cap)
    const arrived = once(peer, 'request', { signal: AbortSignal.timeout(2500) })
    const result = admin.call(route, { capabilityId }, action === 'disable' ? 400 : 403)
    const [, res] = await arrived
    if (action === 'disable') await admin.call('/capabilities', { ...cap, enabled: false })
    else await admin.call('/auth/logout', {})
    res.end('[{"sampleId":"late","reply":"敏感内容"}]')
    assert.ok(!JSON.stringify(await result).includes('敏感内容'))
  }
})
