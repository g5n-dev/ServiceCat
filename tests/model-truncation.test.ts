import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { phraseDefaults } from '../quality.ts'
import { chat, ModelError, type Connection } from '../server/model-transport.ts'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

async function local(t: TestContext, reply: (res: ServerResponse) => void) {
  const server = createServer((_req, res) => reply(res)).listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

const partial = '保修期为'
const json = JSON.stringify({ choices: [{ message: { content: partial }, finish_reason: 'length' }] })
const sse =
  'data: {"choices":[{"delta":{"content":"保修期为"}}]}\n\ndata: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'

test('明确达到输出上限时，普通 JSON、SSE 和 NDJSON 终止标记不能掩盖截断', async (t) => {
  let body = '',
    mime = ''
  const baseUrl = await local(t, (res) => res.writeHead(200, { 'Content-Type': mime }).end(body))
  for (const [provider, stream, format, data] of [
    ['openai', false, 'application/json', json],
    ['openai', true, 'text/event-stream', sse],
    [
      'anthropic',
      false,
      'application/json',
      JSON.stringify({ content: [{ type: 'text', text: partial }], stop_reason: 'max_tokens' }),
    ],
    [
      'anthropic',
      true,
      'text/event-stream',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"保修期为"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"}}\n\ndata: {"type":"message_stop"}\n\n',
    ],
    [
      'ollama',
      false,
      'application/json',
      JSON.stringify({ message: { content: partial }, done: true, done_reason: 'length' }),
    ],
    [
      'ollama',
      true,
      'application/x-ndjson',
      '{"message":{"content":"保修期为"},"done":false}\n{"done":true,"done_reason":"length"}\n',
    ],
  ] as const) {
    body = data
    mime = format
    const connection: Connection = {
      key: '',
      config: {
        id: 'test',
        kind: 'chat',
        name: '本机',
        model: 'local',
        baseUrl,
        timeoutMs: 2000,
        active: true,
        hasKey: false,
        maxTokens: 50,
        stream,
        provider,
      },
    }
    const parts: string[] = []
    await assert.rejects(
      chat(connection, { signal: new AbortController().signal, messages: [], onToken: (v) => parts.push(v) }),
      (e) => e instanceof ModelError && e.status === 502 && e.message === '回复超出长度限制',
      provider + ' / ' + format,
    )
    assert.deepEqual(parts, stream ? [partial] : [])
  }
})

test('对外模型入口以本地规则替换截断内容，流结束后与重开会话均不遗留半句和成功事件', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  let calls = 0
  const upstream = await local(t, (res) => {
    const stream = ++calls === 2
    res
      .writeHead(200, { 'Content-Type': stream ? 'text/event-stream' : 'application/json' })
      .end(stream ? sse : json)
  })
  const model = await admin.call(
    '/models',
    {
      name: '本机截断',
      kind: 'chat',
      provider: 'openai',
      model: 'local',
      baseUrl: upstream,
      active: true,
      stream: true,
    },
    201,
  )
  await admin.call('/flows', {
    id: 'model-only',
    name: '模型回复',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', value: '*', x: 0, y: 0, label: '问题' },
      { id: 'answer', type: 'model', value: '请回答问题', x: 180, y: 0, label: '回复' },
    ],
    edges: [{ id: 'edge', source: 'start', target: 'answer' }],
  })
  const agent = (await admin.call('/state')).agents[0]
  await admin.call('/agents', { ...agent, modelId: model.id, flowId: 'model-only' })
  const { baseUrl } = await admin.call('/entry-settings')
  const { key } = await admin.call('/entry-settings', { action: 'rotate', agentId: agent.id })
  for (const stream of [false, true]) {
    const result = await fetch(baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: agent.id,
        stream,
        messages: [{ role: 'user', content: '耳机保修多久' }],
      }),
    })
    assert.equal(result.status, 200)
    const output = await result.text()
    assert.ok(output.includes(phraseDefaults.fallback))
    assert.ok(!output.includes(partial))
  }
  assert.equal(calls, 2)
  await reopenWorkspace()
  const state: State = await admin.call('/state')
  assert.equal(state.events.filter((e) => e.type === 'model.failed').length, 2)
  assert.equal(state.events.filter((e) => e.type === 'model.completed').length, 0)
  assert.equal(state.sessions.length, 2)
  for (const session of state.sessions) {
    const replies = session.messages.filter((m) => m.role === 'assistant')
    assert.equal(replies.length, 1)
    assert.equal(replies[0].text, phraseDefaults.fallback)
    assert.equal(replies[0].streaming, false)
    assert.equal(session.intents[0].status, 'failed')
  }
})

test('文本模型 · 过滤和工具声明先于同帧文字处理，拦截迟报终止标记', async (t) => {
  let body = ''
  const baseUrl = await local(t, (res) =>
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(body),
  )
  const connection: Connection = {
    key: '',
    config: {
      id: 'test',
      kind: 'chat',
      name: '测试',
      model: 'local',
      baseUrl,
      timeoutMs: 2000,
      active: true,
      hasKey: false,
      maxTokens: 50,
      stream: true,
      provider: 'openai',
    },
  }
  for (const extra of [
    { finish_reason: 'content_filter' },
    { delta: { content: '不应显示', refusal: '拒绝' } },
    { finish_reason: 'tool_calls' },
    { finish_reason: 'function_call' },
    { delta: { content: '不应显示', tool_calls: [{ index: 0 }] } },
    { delta: { content: '不应显示', function_call: { name: 'test' } } },
  ]) {
    body =
      'data: {"choices":[{"delta":{"content":"安全前缀"}}]}\n\n' +
      'data: ' +
      JSON.stringify({ choices: [{ delta: { content: '不应显示' }, ...extra }] }) +
      '\n\ndata: [DONE]\n\n'
    const parts: string[] = []
    await assert.rejects(
      chat(connection, { signal: new AbortController().signal, messages: [], onToken: (v) => parts.push(v) }),
      (error) => error instanceof ModelError && error.status === 502,
    )
    assert.deepEqual(parts, ['安全前缀'])
  }
})
