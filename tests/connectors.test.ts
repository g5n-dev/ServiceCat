import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { credential, environment } from './httpFixture.ts'
import type { Capability, State, Task } from '../shared.ts'

type Hit = { url: string; method: string; headers: IncomingHttpHeaders; body: Record<string, any> }
const endpoint = '/capabilities/test'
const discover = '/a2a/discover'
const text = '检索特价产品 "甲"'
function capability(url: string, options: Partial<Capability> = {}): Capability {
  return {
    id: 'partner',
    name: '外部智能体',
    kind: 'a2a',
    risk: 'low',
    description: '',
    enabled: true,
    timeoutMs: 2000,
    url,
    ...options,
  }
}
function trial(capability: Capability, confirm = true, input: Record<string, unknown> = { text }) {
  return { capability, input, confirm }
}
async function mock(t: TestContext, reply: (hit: Hit) => unknown) {
  const hits: Hit[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const hit: Hit = {
      url: req.url!,
      method: req.method!,
      headers: req.headers,
      body: body ? JSON.parse(body) : {},
    }
    hits.push(hit)
    if (hit.url === '/slow') return
    if (hit.url === '/redirect') {
      res.writeHead(302, { location: '/outside' })
      res.end()
      return
    }
    const answer = reply(hit)
    if (answer === undefined) res.writeHead(202)
    else res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  return { hits, root: 'http://127.0.0.1:' + (server.address() as AddressInfo).port }
}
const rpc = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result })
const answer = { role: 'ROLE_AGENT', messageId: 'r', parts: [{ text: '有库存' }] }

test('HTTP 和 MCP 草稿试调用受权限、写入确认、模板和 Schema 限制，执行不保存配置', async (t) => {
  const { admin, account, guest } = await environment(t)
  const op = await account('operator'),
    agent = await account('agent')
  const token = credential()
  const { root, hits } = await mock(t, ({ body }) => {
    if (body.method === 'initialize') return rpc(body.id, { protocolVersion: '2025-06-18' })
    if (body.method === 'notifications/initialized') return
    if (body.method === 'tools/call') return rpc(body.id, { structuredContent: { message: 'MCP 成功' } })
    return { message: '获得结果', echo: 'Bearer ' + token, [token]: '已处理' }
  })
  const get = capability(root + '/query/{{orderId}}', {
    kind: 'http',
    method: 'GET',
    secret: token,
    body: '{"q":"{{text}}"}',
  })
  const probe = trial(get, false, { orderId: 'A/B', text })
  for (const client of [op, agent, guest]) {
    await client.call(endpoint, probe, 403)
    await client.call(discover, { url: root }, 403)
  }
  for (const cap of [
    { ...get, method: 'POST' as const },
    { ...get, risk: 'high' as const },
    { ...get, kind: 'mcp' as const, tool: 'search' },
  ])
    await admin.call(endpoint, { ...probe, capability: cap }, 400)
  await admin.call(endpoint, trial(get), 400)
  await admin.call(endpoint, trial(get, true, { text: 'a'.repeat(70000) }), 400)
  await admin.call(endpoint, trial({ ...get, kind: 'builtin' }), 400)
  const invalid = await admin.call(
    endpoint,
    { ...probe, capability: { ...get, secret: token + '\ninvalid' } },
    400,
  )
  assert.ok(!JSON.stringify(invalid).includes(token))
  assert.equal(hits.length, 0)
  const response = await admin.call(endpoint, probe)
  assert.deepEqual(response.result, { message: '获得结果', echo: 'Bearer [已隐藏]', '[已隐藏]': '已处理' })
  assert.ok(Number.isInteger(response.elapsedMs) && response.elapsedMs >= 0)
  const routed = new URL(hits[0].url, root)
  assert.equal(routed.pathname, '/query/A%2FB')
  assert.equal(routed.searchParams.get('q'), text)
  assert.equal(hits[0].headers.authorization, 'Bearer ' + token)
  const post = {
    ...get,
    method: 'POST' as const,
    url: root + '/order',
    schema: '{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}',
  }
  await admin.call(endpoint, trial({ ...post, body: '{"value":1}' }), 400)
  assert.equal(hits.length, 1)
  await admin.call(endpoint, trial(post))
  assert.equal(hits[1].method, 'POST')
  assert.deepEqual(hits[1].body, { q: text })
  const mcp = { ...post, kind: 'mcp' as const, tool: 'search' }
  assert.deepEqual((await admin.call(endpoint, trial(mcp))).result, { message: 'MCP 成功' })
  assert.deepEqual(
    hits.slice(2).map((hit) => hit.body.method),
    ['initialize', 'notifications/initialized', 'tools/call'],
  )
  assert.deepEqual(hits.at(-1)?.body.params, { name: 'search', arguments: { q: text } })
  const state: State = await admin.call('/state')
  assert.equal(
    state.capabilities.some((cap) => cap.id === get.id),
    false,
  )
  assert.equal(state.tasks.length, 0)
  assert.ok(!JSON.stringify(state).includes(token))
})

test('A2A 发现只读 Agent Card，拒绝跨源转发、重定向及过期凭据，支持 v1 与旧版 JSON-RPC', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const token = credential()
  const other = await mock(t, () => ({}))
  const local = await mock(t, ({ url, body }) => {
    const card = { name: '商品助手', description: '检索库存', skills: [{ id: 'lookup', name: '查库存' }] }
    if (url === '/legacy.json')
      return {
        ...card,
        preferredTransport: 'HTTP+JSON',
        protocolVersion: '0.3.0',
        additionalInterfaces: [{ transport: 'JSONRPC', url: local.root + '/v03' }],
      }
    if (url === '/bad.json') return { ...card, supportedInterfaces: [] }
    if (url === '/rpc') return rpc(body.id, { message: answer })
    return {
      ...card,
      supportedInterfaces: [
        { protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', url: local.root + '/rest' },
        {
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
          url: (url === '/cross.json' ? other.root : local.root) + '/rpc',
        },
      ],
    }
  })
  const { root, hits } = local
  const card = await admin.call(discover, { url: root, secret: token })
  assert.deepEqual(card, {
    name: '商品助手',
    description: '检索库存',
    skills: ['查库存'],
    a2aVersion: '1.0',
    url: root + '/rpc',
  })
  assert.equal(hits[0].url, '/.well-known/agent-card.json')
  assert.equal(hits[0].headers.authorization, 'Bearer ' + token)
  assert.equal(hits.length, 1)
  assert.equal((await admin.call(discover, { url: root + '/legacy.json' })).a2aVersion, '0.3')
  await admin.call(discover, { url: root + '/bad.json' }, 400)
  await admin.call(discover, { url: root + '/cross.json', secret: token }, 400)
  await admin.call(discover, { url: root + '/redirect', secret: token }, 400)
  assert.ok(!hits.some((hit) => hit.url === '/outside'))
  const cap = capability(card.url, { a2aVersion: '1.0' })
  await admin.call('/capabilities', { ...cap, secret: token })
  await reopenWorkspace()
  await admin.call(discover, { id: cap.id, url: root })
  assert.equal(hits.at(-1)!.headers.authorization, 'Bearer ' + token)
  await admin.call(discover, { id: cap.id, url: other.root }, 400)
  await admin.call(endpoint, trial({ ...cap, url: other.root }), 400)
  await admin.call('/capabilities', { ...cap, url: other.root }, 400)
  assert.equal(other.hits.length, 0)
  const saved: State = await admin.call('/state')
  assert.ok(!JSON.stringify(saved).includes(token))
  const projected = saved.capabilities.find((c) => c.id === cap.id)!
  assert.equal(projected.hasSecret, true)
  const request = trial(projected)
  await admin.call(endpoint, request)
  assert.equal(hits.at(-1)!.headers.authorization, 'Bearer ' + token)
  await admin.call(endpoint, { ...request, capability: { ...projected, clearSecret: true } })
  assert.equal(hits.at(-1)!.headers.authorization, undefined)
  await admin.call(endpoint, request)
  assert.equal(hits.at(-1)!.headers.authorization, 'Bearer ' + token)
})

test('JSON-RPC 版本、消息身份和任务终态按真实线路校验，不把处理中或失败当成已完成', async (t) => {
  const { admin } = await environment(t)
  const { root, hits } = await mock(t, ({ body, url }) => {
    if (url === '/error') return { jsonrpc: '2.0', id: body.id, error: { code: -1, message: '内部故障' } }
    if (url === '/mismatch') return rpc(999, { message: answer })
    if (url === '/message') return rpc(body.id, { message: answer })
    if (url === '/legacy')
      return rpc(body.id, { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: '旧消息' }] })
    if (url === '/old-task')
      return rpc(body.id, {
        kind: 'task',
        id: 't',
        status: { state: 'completed' },
        artifacts: [{ parts: [{ kind: 'text', text: '旧任务' }] }],
      })
    const task = {
      id: 'task-1',
      status: { state: 'TASK_STATE_' + url.slice(1) },
      artifacts: [{ parts: [{ text: '已受理' }, { text: '完成' }] }],
    }
    return rpc(body.id, { task })
  })
  const cap = capability(root + '/message', { body: '{"text":"问题：{{text}}","unused":"内部参数"}' })
  await admin.call(endpoint, trial(cap, false), 400)
  await admin.call(endpoint, trial({ ...cap, body: '{"text":42}' }), 400)
  await admin.call(endpoint, trial({ ...cap, body: '{"text":""}' }), 400)
  assert.equal(hits.length, 0)
  const message = await admin.call(endpoint, trial(cap))
  assert.deepEqual(message.result, { text: '有库存' })
  const next = hits[0]
  assert.equal(next.headers['a2a-version'], '1.0')
  assert.equal(next.body.method, 'SendMessage')
  assert.deepEqual(next.body.params, {
    message: {
      messageId: next.headers['idempotency-key'],
      role: 'ROLE_USER',
      parts: [{ text: '问题：' + text }],
    },
    configuration: { returnImmediately: false },
  })
  const old = capability(root + '/legacy', { a2aVersion: '0.3' })
  assert.deepEqual((await admin.call(endpoint, trial(old))).result, { text: '旧消息' })
  assert.equal(hits[1].headers['a2a-version'], '0.3')
  assert.equal(hits[1].body.method, 'message/send')
  assert.deepEqual(hits[1].body.params.message, {
    kind: 'message',
    messageId: hits[1].headers['idempotency-key'],
    role: 'user',
    parts: [{ kind: 'text', text }],
  })
  assert.equal(hits[1].body.params.configuration.blocking, true)
  assert.deepEqual((await admin.call(endpoint, trial({ ...old, url: root + '/old-task' }))).result, {
    text: '旧任务',
    taskId: 't',
  })
  assert.deepEqual((await admin.call(endpoint, trial(capability(root + '/COMPLETED')))).result, {
    text: '已受理\n完成',
    taskId: 'task-1',
  })
  for (const name of [
    'error',
    'mismatch',
    'WORKING',
    'SUBMITTED',
    'REJECTED',
    'CANCELED',
    'INPUT_REQUIRED',
    'FAILED',
    'AUTH_REQUIRED',
  ])
    await admin.call(endpoint, trial(capability(root + '/' + name)), 400)
  const timeout = await admin.call(endpoint, trial(capability(root + '/slow', { timeoutMs: 100 })), 400)
  assert.match(timeout.error, /超时/)
})

test('A2A 流程须经管理员审批，复用任务幂等编号，变更线路后拒绝执行旧审批', async (t) => {
  const { admin, guest, account } = await environment(t)
  const op = await account('operator')
  const token = credential()
  let working = false
  const { root, hits } = await mock(t, ({ body }) =>
    rpc(
      body.id,
      working ? { task: { id: 'q', status: { state: 'TASK_STATE_WORKING' } } } : { message: answer },
    ),
  )
  const cap = capability(root + '/rpc')
  await admin.call('/capabilities', { ...cap, secret: token })
  const state = async (): Promise<State> => admin.call('/state')
  const initial = await state()
  const flow = initial.flows[0]
  const agent = initial.agents[0]
  await op.call('/agents', { ...agent, flowId: flow.id, capabilityIds: [...agent.capabilityIds, cap.id] })
  await op.call('/rules', {
    id: 'partner.rule',
    type: 'product.lookup',
    name: '商品检索',
    enabled: true,
    keywords: ['检索'],
    capabilityId: cap.id,
    risk: 'low',
    priority: 100,
  })
  const preview = await op.call('/preview', { text, agentId: agent.id })
  assert.ok(preview.nodeIds.length >= 2)
  assert.match(preview.steps.join(' '), /需审批/)
  const { id } = await guest.call('/sessions', {}, 201)
  const queue = async () => {
    await guest.call('/sessions/' + id + '/messages', { text })
    const job = (await state()).tasks[0]
    assert.equal(job.status, 'waiting_approval')
    return job.id
  }
  const approve = async (id: string) => {
    await admin.call('/tasks/' + id + '/approve', {})
    let task: Task | undefined
    for (let i = 0; i < 100; i++) {
      task = (await state()).tasks.find((job) => job.id === id)!
      if (['failed', 'completed', 'uncertain'].includes(task.status)) return task
      await wait(10)
    }
    throw Error('task did not settle: ' + task?.status)
  }
  const first = await queue()
  await op.call('/tasks/' + first + '/approve', {}, 403)
  assert.equal(hits.length, 0)
  const completed = await approve(first)
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.result, { text: '有库存' })
  assert.equal(hits[0].body.params.message.messageId, first)
  assert.equal(hits[0].headers.authorization, 'Bearer ' + token)
  const customer = await guest.call('/state')
  assert.ok(JSON.stringify(customer.sessions[0].messages).includes('有库存'))
  assert.ok(!JSON.stringify(customer).includes(token))
  working = true
  assert.equal((await approve(await queue())).status, 'uncertain')
  const stale = await queue()
  await admin.call('/capabilities', { ...cap, a2aVersion: '0.3' })
  assert.equal((await approve(stale)).status, 'failed')
  assert.equal(hits.length, 2)
})
