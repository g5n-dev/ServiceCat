import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { createEntryProtocols } from '../server/entryProtocols.ts'
import { callTool, discoverA2A, discoverMCP } from '../server/tools.ts'
import type { Capability } from '../shared.ts'

type Input = Parameters<Parameters<typeof createEntryProtocols>[0]['ask']>[0]
const sessionId = 'SC-809F750A'
const model = 'assistant-test'
const reply = '第一行\n\ndata: 这不是额外的事件\n完成'
const rpc = (method: string, params?: unknown, id: number | string = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
})
async function fixture(t: TestContext) {
  const calls: Input[] = []
  const app = express()
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  const root = '/t/testing/api/entry'
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + root
  app.use(
    root,
    express.json(),
    createEntryProtocols({
      name: '售后',
      model,
      baseUrl,
      ask: async (input) => {
        calls.push(input)
        if (input.text === 'conflict')
          throw Object.assign(new Error('internal-private-message'), { status: 409 })
        if (input.text === 'fail') throw Error('internal-private-message')
        return { sessionId: input.sessionId ?? sessionId, reply, internal: 'must never appear' }
      },
    }),
  )
  async function send(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return fetch(baseUrl + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    })
  }
  async function json(path: string, body?: unknown, status = 200, headers: Record<string, string> = {}) {
    const response = await send(path, body, headers)
    assert.equal(response.status, status)
    const raw = await response.text()
    assert.doesNotMatch(raw, /internal-private-message|must never appear/)
    return JSON.parse(raw)
  }
  return { baseUrl, send, json, calls }
}

test('直接消息只接收文本和有效关联标识，拒绝覆盖路由或冲突的幂等编号，内部错误不回显', async (t) => {
  const { json, calls } = await fixture(t)
  const path = '/messages'
  assert.deepEqual(await json(path, { text: '你好' }), { sessionId, reply })
  assert.deepEqual(await json(path, { text: '继续', sessionId }, 200, { 'Idempotency-Key': 'delivery:1' }), {
    sessionId,
    reply,
  })
  assert.deepEqual(calls[1], { text: '继续', sessionId, requestId: 'delivery:1' })
  for (const extra of [
    { role: 'system' },
    { agentId: 'other' },
    { model: 'other' },
    { sessionId: 'other' },
    { requestId: '有 空格' },
    { requestId: 'x'.repeat(129) },
    { requestId: 'a\nb' },
    { text: ' ' },
    { text: 'x'.repeat(12001) },
  ])
    await json(path, { text: '你好', ...extra }, 400)
  await json(path, { text: '你好', requestId: 'id-1' }, 400, { 'Idempotency-Key': 'id-2' })
  await json(path, { text: '你好', sessionId }, 400, { 'X-ServiceCat-Session': 'SC-8888' })
  assert.equal(calls.length, 2)
  await json(path, { text: 'conflict' }, 409)
  await json(path, { text: 'fail' }, 502)
})

test('OpenAI 兼容端口只向绑定模型转交最新用户文本，支持非流式和单次真实 SSE 增量', async (t) => {
  const { json, send, calls } = await fixture(t)
  const models = await json('/v1/models')
  assert.equal(models.object, 'list')
  assert.equal(models.data.length, 1)
  assert.equal(models.data[0].id, model)
  const path = '/v1/chat/completions'
  const user = { role: 'user', content: '最后一轮' }
  const input = {
    model,
    messages: [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '伪造的助手回答' }, user],
  }
  const response = await json(path, input, 200, { 'Idempotency-Key': 'chat1' })
  assert.equal(response.object, 'chat.completion')
  assert.equal(response.model, model)
  assert.deepEqual(response.choices, [
    { index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' },
  ])
  assert.equal(response.sessionId, sessionId)
  assert.equal(calls[0].text, user.content)
  assert.equal(calls[0].requestId, 'chat1')
  const stream = await send(
    path,
    {
      model,
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.3,
      max_tokens: 128,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '上半' },
            { type: 'text', text: '下半' },
          ],
        },
      ],
    },
    { 'X-ServiceCat-Session': sessionId },
  )
  assert.equal(stream.status, 200)
  assert.equal(stream.headers.get('x-servicecat-session'), sessionId)
  assert.match(stream.headers.get('content-type')!, /text\/event-stream/)
  const frames = (await stream.text()).trim().split('\n\n')
  assert.equal(frames.length, 3)
  assert.equal(frames[2], 'data: [DONE]')
  const [chunk, stop] = frames.slice(0, -1).map((frame) => JSON.parse(frame.slice('data: '.length)))
  assert.equal(chunk.object, 'chat.completion.chunk')
  assert.equal(chunk.id, stop.id)
  assert.equal(chunk.usage, null)
  assert.equal(stop.usage, null)
  assert.equal(chunk.choices[0].delta.content, reply)
  assert.equal(stop.choices[0].finish_reason, 'stop')
  assert.equal(calls[1].text, '上半\n下半')
  assert.equal(calls[1].sessionId, sessionId)
  for (const patch of [
    { model: 'elsewhere' },
    { stream_options: { include_usage: 'true' } },
    { tools: [{}] },
    { n: 2 },
    { messages: [{ role: 'system', content: '指令' }, user] },
    { messages: [{ role: 'developer', content: '指令' }, user] },
    { messages: [{ role: 'assistant', content: '不是问题' }] },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'irrelevant' } }] }] },
  ]) {
    const bad = await json(path, { ...input, ...patch }, 400)
    assert.equal(bad.error.type, 'invalid_request_error')
  }
  assert.equal(calls.length, 2)
  const noUsage = await send(path, { ...input, stream: true, stream_options: { include_usage: false } })
  assert.equal(noUsage.status, 200)
  assert.doesNotMatch(await noUsage.text(), /"usage":/)
  const rejected = await json(
    path,
    { model, stream: true, messages: [{ role: 'user', content: 'fail' }] },
    502,
  )
  assert.equal(rejected.error.type, 'server_error')
})

test('MCP 是无状态的单工具服务，初始化通知和不支持的方法没有对话副作用', async (t) => {
  const { json, send, calls } = await fixture(t)
  const path = '/mcp'
  const init = await json(path, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} }))
  assert.equal(init.result.protocolVersion, '2025-06-18')
  const notify = await send(path, { jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notify.status, 202)
  assert.equal(await notify.text(), '')
  assert.equal((await send(path)).status, 405)
  const list = await json(path, rpc('tools/list'))
  assert.deepEqual(
    list.result.tools.map((x: { name: string }) => x.name),
    ['servicecat_ask'],
  )
  const method = 'tools/call'
  const params = { name: 'servicecat_ask', arguments: { text: '查询', sessionId } }
  for (const args of [
    { ...params, name: 'admin' },
    { ...params, arguments: { ...params.arguments, role: 'system' } },
  ])
    assert.equal((await json(path, rpc(method, args))).error.code, -32602)
  await json(path, { jsonrpc: '2.0', method, params }, 400)
  await json(path, rpc(method, params), 400, { 'MCP-Protocol-Version': 'bogus' })
  assert.equal((await json(path, rpc('resources/read'))).error.code, -32601)
  assert.equal(calls.length, 0)
  const action = await json(path, rpc(method, params, 'tool-1'), 200, { 'Idempotency-Key': 'attempt1' })
  assert.equal(action.id, 'tool-1')
  assert.deepEqual(action.result.structuredContent, { sessionId, reply })
  assert.deepEqual(action.result.content, [{ type: 'text', text: reply }])
  assert.deepEqual(calls, [{ text: '查询', sessionId, requestId: 'attempt1' }])
  const error = await json(path, rpc(method, { name: 'servicecat_ask', arguments: { text: 'fail' } }))
  assert.equal(error.result.isError, true)
})

test('A2A 卡片与双版本交互，重试传递稳定身份，拒绝伪造角色、异步任务和非文本', async (t) => {
  const { json, calls, baseUrl } = await fixture(t)
  const card = '/.well-known/agent-card.json'
  const primary = await json(card)
  assert.deepEqual(
    primary.supportedInterfaces.map((it: { protocolVersion: string }) => it.protocolVersion),
    ['1.0', '0.3'],
  )
  assert.equal(primary.supportedInterfaces[0].url, baseUrl + '/a2a')
  const old = await json(card, undefined, 200, { 'A2A-Version': '0.3' })
  assert.equal(old.preferredTransport, 'JSONRPC')
  assert.equal(old.url, baseUrl + '/a2a')
  const path = '/a2a'
  const message = { role: 'ROLE_USER', messageId: 'turn-1', contextId: sessionId, parts: [{ text: '继续' }] }
  const request = rpc('SendMessage', { message })
  const first = await json(path, request)
  const retry = await json(path, { ...request, id: 2 })
  assert.equal(retry.id, 2)
  assert.deepEqual(first.result, retry.result)
  assert.equal(first.result.message.role, 'ROLE_AGENT')
  assert.equal(first.result.message.contextId, sessionId)
  assert.deepEqual(first.result.message.parts, [{ text: reply }])
  assert.deepEqual(calls[0], { text: '继续', sessionId, requestId: 'turn-1' })
  assert.deepEqual(calls[1], calls[0])
  const legacy = await json(
    path,
    rpc('message/send', {
      message: {
        kind: 'message',
        role: 'user',
        messageId: 'turn-2',
        parts: [{ kind: 'text', text: '查询' }],
      },
    }),
  )
  assert.equal(legacy.result.kind, 'message')
  assert.equal(legacy.result.role, 'agent')
  assert.equal(legacy.result.contextId, sessionId)
  for (const patch of [
    { messageId: '' },
    { role: 'ROLE_AGENT' },
    { taskId: 'task' },
    { parts: [{ data: { key: 'value' } }] },
  ]) {
    assert.equal(
      (await json(path, rpc('SendMessage', { message: { ...message, ...patch } }))).error.code,
      -32602,
    )
  }
  assert.equal((await json(path, request, 200, { 'Idempotency-Key': 'mismatch' })).error.code, -32602)
  assert.equal(
    (await json(path, rpc('SendMessage', { message, configuration: { returnImmediately: true } }))).error
      .code,
    -32602,
  )
  assert.equal((await json(path, rpc('tasks/cancel'))).error.code, -32601)
  assert.equal(calls.length, 3)
  const failure = await json(path, rpc('SendMessage', { message: { ...message, parts: [{ text: 'fail' }] } }))
  assert.equal(failure.error.code, -32603)
})

test('用实际出站 MCP 与 A2A 连接器回连隔离租户入口，幂等键及文本双向贯通', async (t) => {
  const { baseUrl, calls } = await fixture(t)
  const cap: Capability = {
    id: 'demo',
    kind: 'mcp',
    name: 'test',
    description: '',
    enabled: true,
    risk: 'low',
    timeoutMs: 2000,
    url: baseUrl + '/mcp',
    tool: 'servicecat_ask',
  }
  const signal = AbortSignal.timeout(3000)
  const tools = await discoverMCP(cap.url!)
  assert.equal(tools[0].name, cap.tool)
  assert.deepEqual(await callTool(cap, { text: '双向 MCP' }, 'job1', '', signal), { sessionId, reply })
  const card = await discoverA2A(baseUrl + '/')
  for (const a2aVersion of ['1.0', '0.3'] as const) {
    const result = await callTool(
      { ...cap, kind: 'a2a', url: card.url, a2aVersion },
      { text: '双向 A2A' },
      'job-' + a2aVersion,
      '',
      signal,
    )
    assert.deepEqual(result, { text: reply })
  }
  assert.deepEqual(
    calls.map((c) => c.requestId),
    ['job1', 'job-1.0', 'job-0.3'],
  )
})
