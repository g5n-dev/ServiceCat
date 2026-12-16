import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { createGateway } from '../server/gateway.ts'
import { chat, discover, ModelError, speech, type Connection } from '../server/model-transport.ts'
import type { State } from '../shared.ts'

async function serve(t: TestContext, app: express.Express) {
  const server = app.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

async function provider(
  t: TestContext,
  handler: express.RequestHandler,
  protocol: Connection['config']['provider'] = 'openai',
): Promise<Connection> {
  const baseUrl = await serve(t, express().use(handler))
  return {
    key: '',
    config: {
      id: 'test',
      name: 'test',
      kind: 'chat',
      model: 'test',
      provider: protocol,
      baseUrl,
      timeoutMs: 1500,
      stream: true,
      active: true,
      hasKey: false,
      maxTokens: 50,
    },
  }
}

function barrier() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const input = () => ({ signal: new AbortController().signal, messages: [], onToken() {} })
const prefix = 'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'
const done = 'data: [DONE]\n\n'
const invalid = (error: unknown) =>
  error instanceof ModelError && error.status === 502 && !error.message.includes('VENDOR_PRIVATE')

for (const [label, protocol, data] of [
  [
    '损坏的 UTF-8',
    'openai',
    Buffer.concat([
      Buffer.from(prefix + 'data: {"choices":[{"delta":{"content":"'),
      Buffer.from([0xff]),
      Buffer.from('"}}]}\n\n' + done),
    ]),
  ],
  ['损坏的输出增量', 'openai', prefix + 'data: {"choices":[{"delta":{"content":42}}]}\n\n' + done],
  [
    'NDJSON 中的非 JSON 数据',
    'ollama',
    '{"message":{"content":"部分"},"done":false}\nVENDOR_PRIVATE\n{"done":true}\n',
  ],
  [
    '缺少原生结束事件',
    'anthropic',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"部分"}}\n\n' + done,
  ],
  ['非对象事件', 'openai', prefix + 'data: null\n\n' + done],
  [
    '错误事件省略 JSON 错误字段',
    'openai',
    prefix + 'event: error\ndata: {"message":"VENDOR_PRIVATE"}\n\n' + done,
  ],
  ['损坏的多行事件', 'openai', prefix + 'data: {"choices":\ndata: VENDOR_PRIVATE}\n\n' + done],
  ['含隐私的上游错误', 'openai', prefix + 'data: {"error":{"message":"VENDOR_PRIVATE"}}\n\n' + done],
] as const) {
  test('模型流拒绝部分成功 · ' + label, async (t) => {
    const remote = await provider(
      t,
      (_req, res) => res.type(protocol === 'ollama' ? 'application/x-ndjson' : 'text/event-stream').end(data),
      protocol,
    )
    await assert.rejects(chat(remote, input()), invalid)
  })
}

test('SSE 多行增量和多行用量均可跨块，兼容 CR、CRLF 和只有单换行的兼容端', async (t) => {
  const remote = await provider(t, (_req, res) => {
    res.type('text/event-stream')
    res.write(': ping\r\revent: message\rdata: {"choices":[\r')
    setImmediate(() => {
      res.write('\ndata: {"delta":{"content":"正确"}}\rdata: ]}\r\r')
      res.write(
        'data: {"choices":[{"delta":{"content":"!"}}]}\ndata: {"choices":[{"finish_reason":"stop"}]}\n\n',
      )
      res.end('data: {"usage":{"prompt_tokens":12,\r\ndata: "completion_tokens":3}}\r\n\r\ndata: [DONE]')
    })
  })
  const parts: string[] = []
  assert.deepEqual(await chat(remote, { ...input(), onToken: (part) => parts.push(part) }), {
    text: '正确!',
    inputTokens: 12,
    outputTokens: 3,
  })
  assert.deepEqual(parts, ['正确', '!'])
})

test('多行 SSE 按整帧限制长度，拆成多条 data 不能绕过上限', async (t) => {
  const remote = await provider(t, (_req, res) => {
    const part = JSON.stringify('a'.repeat(1_000_000))
    res.type('text/event-stream').write(prefix)
    res.write('data: {"metadata":[\ndata: ' + part + ',\n')
    res.end('data: ' + part + ']}\n\n' + done)
  })
  await assert.rejects(chat(remote, input()), { status: 502, message: '模型响应帧过长' })
})

test('兼容 SSE 注释、事件元数据、用量尾帧和没有尾换行的结束标记', async (t) => {
  const remote = await provider(t, (_req, res) =>
    res
      .type('text/event-stream')
      .end(
        ': ping\nretry: 1000\nid: 1\nevent: message\n' +
          prefix +
          'data: {"choices":[],"usage":{"completion_tokens":4}}\n\ndata: [DONE]',
      ),
  )
  assert.deepEqual(await chat(remote, input()), {
    text: '部分',
    inputTokens: 0,
    outputTokens: 4,
    usage: { input: null, output: 4, total: null },
  })
})

test('模型文本回调区分原生增量与完整消息，即使请求设置了 stream', async (t) => {
  const cases = [
    ['ollama', 'application/json', '{"message":{"content":"答"},"done":true}', 'buffered'],
    ['ollama', 'application/x-ndjson', '{"message":{"content":"答"},"done":false}\n{"done":true}', 'stream'],
    ['anthropic', 'application/json', '{"content":[{"type":"text","text":"答"}]}', 'buffered'],
    [
      'anthropic',
      'text/event-stream',
      'data: {"delta":{"type":"text_delta","text":"答"}}\n\ndata: {"type":"message_stop"}\n\n',
      'stream',
    ],
    [
      'openai',
      'application/json',
      '{"choices":[{"delta":{"content":"答"},"finish_reason":"stop"}]}',
      'buffered',
    ],
  ] as const
  for (const [protocol, mime, body, expected] of cases) {
    const remote = await provider(t, (_req, res) => res.type(mime).end(body), protocol)
    const calls: unknown[] = []
    const reply = await chat(remote, { ...input(), onToken: (part, mode) => calls.push({ part, mode }) })
    assert.equal(reply.text, '答')
    assert.deepEqual(calls, [{ part: '答', mode: expected }], protocol + ' ' + mime)
  }
})

test('最终增量回调触发取消时不报告成功', async (t) => {
  const remote = await provider(
    t,
    (_req, res) => res.type('application/x-ndjson').end('{"message":{"content":"末尾"},"done":true}\n'),
    'ollama',
  )
  const controller = new AbortController()
  await assert.rejects(
    chat(remote, { ...input(), signal: controller.signal, onToken: () => controller.abort() }),
    { name: 'AbortError' },
  )
})

test('非流式响应在回调中取消时不会返回内容', async (t) => {
  const remote = await provider(t, (_req, res) => res.json({ choices: [{ message: { content: '回复' } }] }))
  remote.config.stream = false
  const controller = new AbortController()
  await assert.rejects(
    chat(remote, { ...input(), signal: controller.signal, onToken: () => controller.abort() }),
    { name: 'AbortError' },
  )
})

test('流已输出首个增量后 TCP 连接断开，不会把部分内容视为成功', async (t) => {
  let cut!: () => void
  const remote = await provider(t, (_req, res) => {
    cut = () => res.destroy()
    res.type('text/event-stream').write(prefix)
  })
  const tokens: string[] = []
  await assert.rejects(
    chat(remote, {
      ...input(),
      onToken: (text) => {
        tokens.push(text)
        cut()
      },
    }),
    invalid,
  )
  assert.deepEqual(tokens, ['部分'])
})

test('无 Content-Length 的 JSON 按实际接收字节限流', async (t) => {
  const remote = await provider(t, (_req, res) => {
    res.type('application/json').write('{"data":[], "extra":"')
    res.write('x'.repeat(8 * 1024 * 1024))
    res.end('"}')
  })
  await assert.rejects(discover(remote, input().signal), invalid)
})

test('TTS 遇到错误类型立即释放仍在发送的响应体', async (t) => {
  const closed = barrier()
  const remote = await provider(t, (_req, res) => {
    res.once('close', () => closed.resolve())
    res.type('text/html').write('VENDOR_PRIVATE')
  })
  await assert.rejects(speech(remote, '你好', input().signal), invalid)
  await waitForClose(closed.promise)
})

async function waitForClose(closed: Promise<void>) {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('上游连接未释放')), 700)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('已返回响应头的服务超时按 504 处理并释放连接', { timeout: 4000 }, async (t) => {
  const closed = barrier()
  const remote = await provider(t, (_req, res) => {
    res.once('close', () => closed.resolve())
    res.type('text/event-stream').write(prefix)
  })
  remote.config.timeoutMs = 250
  await assert.rejects(chat(remote, input()), { status: 504 })
  await waitForClose(closed.promise)
})

test('发现模型时超大 JSON 声明在读入响应体前失败', async (t) => {
  const remote = await provider(t, (_req, res) => {
    res.type('application/json').set('Content-Length', '99999999').flushHeaders()
  })
  remote.config.timeoutMs = 400
  await assert.rejects(discover(remote, input().signal), invalid)
})

test('关闭模型测试的客户端连接会终止上游且不记录为服务故障', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-model-resilience-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const started = barrier()
  const closed = barrier()
  const remote = await provider(t, (_req, res) => {
    res.once('close', () => closed.resolve())
    res.type('text/event-stream').write(prefix)
    started.resolve()
  })
  const events: string[] = []
  const gateway = createGateway({
    state: { models: [] } as unknown as State,
    save() {},
    dataDir,
    emit: (event) => events.push(event),
  })
  const app = express().use(express.json()).use(gateway.router)
  app.use(((_err, _req, res, _next) => res.end()) as express.ErrorRequestHandler)
  const host = await serve(t, app)
  const controller = new AbortController()
  const probe = fetch(host + '/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...remote.config, id: undefined }),
    signal: controller.signal,
  })
  await Promise.race([started.promise, probe.then(() => assert.fail('上游未收到请求'))])
  controller.abort()
  await assert.rejects(probe, { name: 'AbortError' })
  await waitForClose(closed.promise)
  assert.deepEqual(events, [])
})

test('非流式用量保留明确的零和仅总数，拒绝把无效值或缺项变成零', async (t) => {
  const cases = [
    [undefined, null, null, null],
    [null, null, null, null],
    [{ prompt_tokens: 0, completion_tokens: 0 }, 0, 0, 0],
    [{ prompt_tokens: 0 }, 0, null, null],
    [{ completion_tokens: 0 }, null, 0, null],
    [{ total_tokens: 0 }, null, null, 0],
    [{ total_tokens: 47 }, null, null, 47],
    [{ completion_tokens: 3, total_tokens: 47 }, null, 3, 47],
    [{ prompt_tokens: 7, total_tokens: 2 }, 7, null, null],
    [
      { prompt_tokens: -1, completion_tokens: 1.5, total_tokens: Number.MAX_SAFE_INTEGER + 1 },
      null,
      null,
      null,
    ],
    [{ prompt_tokens: '12', completion_tokens: false, total_tokens: [] }, null, null, null],
    [{ prompt_tokens: 0, completion_tokens: 2, total_tokens: 2 }, 0, 2, 2],
    [{ input_tokens: 1, output_tokens: 0, total_tokens: 1 }, 1, 0, 1],
  ] as const
  let index = 0
  const remote = await provider(t, (_req, res) =>
    res.json({
      choices: [{ message: { content: 'OK' } }],
      usage: cases[index++][0],
    }),
  )
  remote.config.stream = false
  for (const [usage, inputTokens, outputTokens, total] of cases) {
    const actual = await chat(remote, input())
    assert.deepEqual(
      actual,
      {
        text: 'OK',
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        usage: { input: inputTokens, output: outputTokens, total },
      },
      JSON.stringify(usage),
    )
  }
  assert.equal(index, cases.length)
})

test('SSE 最终累计用量取最新有效分项，重复计数和无效更新不得叠加或抹除', async (t) => {
  const snapshots = [
    { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
    { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
    { prompt_tokens: 12, completion_tokens: 7 },
    { prompt_tokens: -1, completion_tokens: 0 },
    { prompt_tokens: null, completion_tokens: '100', total_tokens: 4 },
  ]
  const remote = await provider(t, (_req, res) => {
    res.type('text/event-stream').write(prefix)
    res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
    for (const usage of snapshots) res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n')
    res.end(done)
  })
  assert.deepEqual(await chat(remote, input()), {
    text: '部分',
    inputTokens: 12,
    outputTokens: 0,
    usage: { input: 12, output: 0, total: 12 },
  })
})

test('Anthropic 消息首帧缓存用量与最终输出仅计一次，Ollama 末帧可纠正先前的累计值', async (t) => {
  const events = [
    {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 3,
          cache_creation_input_tokens: 4,
          cache_read_input_tokens: 7,
          output_tokens: 1,
        },
      },
    },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '回答' } },
    { type: 'message_delta', usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 6 } },
    { type: 'message_stop', usage: { output_tokens: 6 } },
  ]
  const anthropic = await provider(
    t,
    (_req, res) =>
      res.type('text/event-stream').end(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
    'anthropic',
  )
  assert.deepEqual(await chat(anthropic, input()), { text: '回答', inputTokens: 14, outputTokens: 6 })
  const local = await provider(
    t,
    (_req, res) =>
      res.type('application/x-ndjson').end(
        [
          { message: { content: '回答' }, done: false, prompt_eval_count: 10, eval_count: 1 },
          { done: false, prompt_eval_count: 10, eval_count: 2 },
          { done: true, prompt_eval_count: 11, eval_count: 9 },
        ]
          .map((e) => JSON.stringify(e))
          .join('\n'),
      ),
    'ollama',
  )
  assert.deepEqual(await chat(local, input()), { text: '回答', inputTokens: 11, outputTokens: 9 })
})

test(
  '上游回传响应头后不再接收 fetch 取消信号，读取截止仍会终止已锁定的响应体',
  { timeout: 4000 },
  async (t) => {
    const remote = await provider(t, (_req, res) => res.sendStatus(500))
    remote.config.timeoutMs = 60
    let mime = 'text/event-stream'
    const stopped: string[] = []
    t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(mime === 'text/event-stream' ? prefix : '{'))
            },
            cancel() {
              stopped.push(mime)
            },
          }),
          { headers: { 'Content-Type': mime } },
        ),
    )
    const parts: string[] = []
    const deadline = async (request: Promise<unknown>) => {
      let timer: NodeJS.Timeout | undefined
      try {
        await assert.rejects(
          Promise.race([
            request,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error('超时未结束读取')), 800)
            }),
          ]),
          { status: 504 },
        )
      } finally {
        clearTimeout(timer)
      }
    }
    await deadline(chat(remote, { ...input(), onToken: (s) => parts.push(s) }))
    assert.deepEqual(parts, ['部分'])
    mime = 'application/json'
    await deadline(discover(remote, input().signal))
    mime = 'audio/mpeg'
    await deadline(speech(remote, '测试', input().signal))
    assert.deepEqual(stopped, ['text/event-stream', 'application/json', 'audio/mpeg'])
  },
)
