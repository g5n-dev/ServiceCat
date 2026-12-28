import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import type { ModelConfig, ModelToolResult } from '../models.ts'
import { chat, ModelError, type Connection } from '../server/model-transport.ts'
import { meterGeneration } from '../server/tokenMeter.ts'

const tool = {
  name: 'order_lookup',
  description: '查询订单',
  parameters: { type: 'object', properties: { number: { type: 'string' } }, required: ['number'] },
}
const args = { number: '订单甲' }
const call = { id: 'c1', name: tool.name, arguments: args }
const result: ModelToolResult = { ...call, content: '已发货' }
const tools = [tool]
const messages = [
  { role: 'system' as const, content: '规则' },
  { role: 'user' as const, content: '查询' },
]
const openaiCall = {
  id: 'c1',
  type: 'function',
  function: { name: tool.name, arguments: JSON.stringify(args) },
}
const openaiChoice = {
  message: { content: '私人草稿', tool_calls: [openaiCall] },
  finish_reason: 'tool_calls',
}
const toolBlock = { type: 'tool_use', id: 'c1', name: tool.name, input: args }
const sse = (...frames: unknown[]) => frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('')
const done = 'data: [DONE]\n\n'
const choice = (c: unknown) => ({ choices: [c] })
const delta = (index: number, fields: object) => choice({ delta: { tool_calls: [{ index, ...fields }] } })
const finish = choice({ delta: {}, finish_reason: 'tool_calls' })

async function fixture(t: TestContext, provider: ModelConfig['provider'] = 'openai') {
  const requests: { path: string; body: Record<string, unknown> }[] = []
  let reply: (r: ServerResponse) => void = (res) => res.writeHead(500).end()
  const server = createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    requests.push({ path: req.url!, body: JSON.parse(body) })
    reply(res)
  }).listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const connection: Connection = {
    key: 'VENDOR_PRIVATE',
    config: {
      id: 'chat',
      name: '模型',
      model: 'test',
      provider,
      baseUrl: 'http://127.0.0.1:' + address.port,
      kind: 'chat',
      stream: true,
      timeoutMs: 3000,
      maxTokens: 500,
      active: true,
      hasKey: true,
    },
  }
  const tokens: string[] = []
  const input = {
    messages,
    tools,
    signal: new AbortController().signal,
    onToken: (token: string) => tokens.push(token),
  }
  return {
    requests,
    input,
    tokens,
    connection,
    respond(handler: typeof reply) {
      reply = handler
    },
    json(value: unknown) {
      reply = (res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    },
    stream(value: string) {
      reply = (res) =>
        res
          .writeHead(200, {
            'Content-Type': provider === 'ollama' ? 'application/x-ndjson' : 'text/event-stream',
          })
          .end(value)
    },
  }
}

test('OpenAI 的决策、结果续轮与最终输出相互隔离，图片仅挂在真实问题上', async (t) => {
  const f = await fixture(t)
  f.connection.config.stream = false
  f.json({ ...choice(openaiChoice), usage: { prompt_tokens: 20, completion_tokens: 6 } })
  const output = await chat(f.connection, f.input)
  assert.deepEqual(output, { text: '', inputTokens: 20, outputTokens: 6, toolCalls: [call] })
  assert.equal(f.requests[0].path, '/chat/completions')
  assert.deepEqual(f.requests[0].body.tools, [{ type: 'function', function: tool }])
  assert.deepEqual(f.requests[0].body.messages, messages)
  const rounds = [[result]]
  f.json(choice({ message: { content: '无需再查' }, finish_reason: 'stop' }))
  const decision = await chat(f.connection, { ...f.input, toolRounds: rounds })
  assert.equal(decision.text, '无需再查')
  assert.deepEqual(f.tokens, [])
  f.connection.config.stream = true
  f.stream(
    sse(
      choice({ delta: { content: '订单' }, finish_reason: null }),
      choice({ delta: { content: '已发货' }, finish_reason: 'stop' }),
    ) + done,
  )
  f.connection.config.vision = true
  const image = 'data:image/png;base64,MTIz'
  const answer = await chat(f.connection, { ...f.input, tools: [], toolRounds: rounds, images: [image] })
  assert.equal(answer.text, '订单已发货')
  assert.deepEqual(f.tokens, ['订单', '已发货'])
  const body = f.requests[2].body
  assert.ok(!Object.hasOwn(body, 'tools'))
  assert.deepEqual(body.messages, [
    messages[0],
    {
      role: 'user',
      content: [
        { type: 'text', text: '查询' },
        { type: 'image_url', image_url: { url: image } },
      ],
    },
    { role: 'assistant', content: null, tool_calls: [openaiCall] },
    { role: 'tool', tool_call_id: 'c1', content: result.content },
  ])
  assert.equal(messages.length, 2)
})

test('OpenAI 多路分片按索引重组，保留结束后的用量，首个字符跨 UTF-8 包', async (t) => {
  const f = await fixture(t)
  const data = Buffer.from(
    sse(
      choice({ delta: { content: '不展示' } }),
      delta(1, { id: 'c2', type: 'function', function: { name: 'order_', arguments: '{"number":"订' } }),
      delta(0, { id: 'c1', type: 'function', function: { name: tool.name, arguments: '{"number":"订单' } }),
      delta(1, { function: { name: 'lookup', arguments: '单乙"}' } }),
      delta(0, { function: { arguments: '甲"}' } }),
      finish,
      { choices: [], usage: { prompt_tokens: 17, completion_tokens: 32, total_tokens: 49 } },
    ) + done,
  )
  const split = data.indexOf('订') + 1
  f.respond((res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(data.subarray(0, split))
    setImmediate(() => res.end(data.subarray(split)))
  })
  const generated = await chat(f.connection, f.input)
  assert.deepEqual(generated.toolCalls, [
    call,
    { id: 'c2', name: tool.name, arguments: { number: '订单乙' } },
  ])
  assert.deepEqual(generated.usage, { input: 17, output: 32, total: 49 })
  assert.equal(generated.text, '')
  assert.deepEqual(f.tokens, [])
})

test('Anthropic 消息与增量参数统一为工具建议，续轮镜像 tool_use 和 tool_result', async (t) => {
  const f = await fixture(t, 'anthropic')
  f.json({ content: [{ type: 'text', text: '先查' }, toolBlock], stop_reason: 'tool_use' })
  assert.deepEqual((await chat(f.connection, f.input)).toolCalls, [call])
  assert.equal(f.requests[0].path, '/messages')
  assert.deepEqual(f.requests[0].body.tools, [
    { name: tool.name, description: tool.description, input_schema: tool.parameters },
  ])
  const start = {
    type: 'content_block_start',
    index: 1,
    content_block: { ...toolBlock, id: 'c2', input: {} },
  }
  const part = (partial_json: string) => ({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json },
  })
  const end = [{ type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }]
  f.stream(
    sse(
      { type: 'message_start', message: { usage: { input_tokens: 7 } } },
      start,
      part('{"number":'),
      part('"订单甲"}'),
      { type: 'content_block_stop', index: 1 },
      ...end,
    ),
  )
  const out = await chat(f.connection, { ...f.input, toolRounds: [[result]] })
  assert.deepEqual(out.toolCalls, [{ ...call, id: 'c2' }])
  assert.deepEqual(f.requests[1].body.messages, [
    messages[1],
    { role: 'assistant', content: [toolBlock] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: result.content }] },
  ])
  assert.equal(out.inputTokens, 7)
  f.stream(sse(start, part('{}'), ...end))
  await assert.rejects(chat(f.connection, f.input), invalid)
  assert.deepEqual(f.tokens, [])
})

test('Ollama 原生 JSON 与 NDJSON 使用对象参数，自动生成轮内引用并保留工具名', async (t) => {
  const f = await fixture(t, 'ollama')
  const message = {
    role: 'assistant',
    content: '先查',
    tool_calls: [{ function: { name: tool.name, arguments: args } }],
  }
  f.connection.config.stream = false
  f.json({ message, done: true, done_reason: 'stop' })
  const first = await chat(f.connection, f.input)
  assert.deepEqual(first.toolCalls, [{ ...call, id: 'local_0_0' }])
  assert.equal(f.requests[0].path, '/api/chat')
  assert.deepEqual(f.requests[0].body.tools, [{ type: 'function', function: tool }])
  f.connection.config.stream = true
  f.stream(
    [
      JSON.stringify({ message, done: false }),
      JSON.stringify({ done: true, done_reason: 'stop', eval_count: 12 }),
    ].join('\n'),
  )
  const next = await chat(f.connection, { ...f.input, toolRounds: [[{ ...result, id: 'local_0_0' }]] })
  assert.deepEqual(next.toolCalls, [{ ...call, id: 'local_1_0' }])
  assert.equal(next.outputTokens, 12)
  assert.deepEqual(f.requests[1].body.messages, [
    ...messages,
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { index: 0, name: tool.name, arguments: args } }],
    },
    { role: 'tool', tool_name: tool.name, content: result.content },
  ])
  assert.deepEqual(f.tokens, [])
})

function invalid(e: unknown) {
  return e instanceof ModelError && e.status === 502 && !/VENDOR_PRIVATE|私人草稿/.test(e.message)
}

test('拒绝未声明、歧义、意外结束、危险结构和超限工具建议，错误不带供应商原文', async (t) => {
  const f = await fixture(t)
  const calls = (...list: unknown[]) =>
    choice({ message: { content: '私人草稿', tool_calls: list }, finish_reason: 'tool_calls' })
  const withArgs = (args: string) => calls({ ...openaiCall, function: { name: tool.name, arguments: args } })
  for (const data of [
    calls(),
    calls(openaiCall, openaiCall),
    calls({ ...openaiCall, id: '' }),
    calls({ ...openaiCall, function: { name: 'VENDOR_PRIVATE', arguments: '{}' } }),
    calls(...Array.from({ length: 9 }, (_, n) => ({ ...openaiCall, id: 'c' + n }))),
    withArgs('{"VENDOR_PRIVATE":'),
    withArgs('[]'),
    withArgs('{"field":{"__proto__":{}}}'),
    withArgs('{"number":1e999}'),
    withArgs('{"number":"' + '测'.repeat(6000) + '"}'),
    withArgs('{"number":' + '['.repeat(18) + ']'.repeat(18) + '}'),
    choice({ ...openaiChoice, finish_reason: 'stop' }),
    choice({ ...openaiChoice, finish_reason: 'length' }),
    choice({
      message: { content: '私人草稿', function_call: openaiCall.function },
      finish_reason: 'function_call',
    }),
    { choices: [openaiChoice, openaiChoice] },
  ]) {
    f.json(data)
    await assert.rejects(chat(f.connection, f.input), invalid)
  }
  const start = delta(0, openaiCall)
  for (const data of [
    sse(start) + done,
    sse(start, delta(0, { id: 'other', function: { arguments: '' } }), finish),
    sse(delta(1, openaiCall), finish),
    sse(start, finish, delta(1, openaiCall)),
    sse(start, { error: 'VENDOR_PRIVATE' }),
  ]) {
    f.stream(data)
    await assert.rejects(chat(f.connection, f.input), invalid)
  }
  f.json(choice(openaiChoice))
  await assert.rejects(chat(f.connection, { ...f.input, toolRounds: [[result]] }), invalid)
  await assert.rejects(chat(f.connection, { ...f.input, tools: [], toolRounds: [[result]] }), invalid)
  assert.deepEqual(f.tokens, [])
})

test('数量、历史字节和定义上限在发起请求前判断', async (t) => {
  const f = await fixture(t)
  for (const invalidInput of [
    { tools: [tool, tool] },
    { tools: [{ ...tool, name: 'bad.name' }] },
    { tools: Array.from({ length: 33 }, (_, i) => ({ ...tool, name: 'cap_' + i })) },
    { tools: [{ ...tool, description: 'x'.repeat(132000) }] },
    { toolRounds: Array.from({ length: 9 }, () => [result]) },
    { toolRounds: [[result], [result]] },
    { toolRounds: [[{ ...result, content: 'y'.repeat(262144) }]] },
  ]) {
    await assert.rejects(chat(f.connection, { ...f.input, ...invalidInput }), { status: 400 })
  }
  assert.equal(f.requests.length, 0)
})

test('取消半途工具决策时终止上游，不交付任何片段', { timeout: 5000 }, async (t) => {
  const f = await fixture(t)
  const abort = new AbortController()
  let close!: () => void
  const closed = new Promise<void>((resolve) => (close = resolve))
  f.respond((res) => {
    res.once('close', close)
    res
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .write(sse(choice({ delta: { content: '未决' } }), delta(0, openaiCall)))
    setTimeout(() => abort.abort(), 20)
  })
  await assert.rejects(chat(f.connection, { ...f.input, signal: abort.signal }), { name: 'AbortError' })
  await closed
  assert.deepEqual(f.tokens, [])
})

test('用量缺失时估算工具声明、历史和输出，保留供应商原始计数', async (t) => {
  const f = await fixture(t)
  f.json(choice(openaiChoice))
  const output = await chat(f.connection, f.input)
  const request = { ...f.input, modelId: 'chat' }
  const metered = await meterGeneration(request, output)
  const replayed = await meterGeneration({ ...request, toolRounds: [[result]] }, output)
  assert.ok(metered.outputTokens > 0)
  assert.ok(replayed.inputTokens > metered.inputTokens)
  assert.deepEqual(metered.toolCalls, output.toolCalls)
  assert.deepEqual(metered.usage?.estimated, ['input', 'output', 'total'])
  const exact = { ...output, inputTokens: 5, outputTokens: 4, usage: { input: 5, output: 4, total: 9 } }
  assert.strictEqual(await meterGeneration(request, exact), exact)
})
