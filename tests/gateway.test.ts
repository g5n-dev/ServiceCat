import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { createGateway } from '../server/gateway.ts'
import type { Generate } from '../models.ts'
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

function temporary(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-gateway-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  return { state: { models: [], agents: [] } as unknown as State, save() {}, dataDir }
}

async function fixture(t: TestContext) {
  const deps = temporary(t)
  const gateway = createGateway(deps)
  const app = express().use(express.json()).use('/api/models', gateway.router)
  const root = (await serve(t, app)) + '/api/models'
  const vendor = express().use(express.json())
  const baseUrl = await serve(t, vendor)
  async function call(path: string, body?: unknown, method = body ? 'POST' : 'GET', status = 200) {
    const response = await fetch(root + path, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    })
    if (response.headers.get('content-type')?.startsWith('audio/')) {
      assert.equal(response.status, status)
      return Buffer.from(await response.arrayBuffer())
    }
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  return {
    deps,
    gateway,
    vendor,
    call,
    baseUrl,
    config: { name: '智能客服', provider: 'openai', baseUrl, model: 'test-model' },
  }
}

const turn = (): Parameters<Generate>[0] => ({
  signal: new AbortController().signal,
  modelId: '',
  messages: [
    { role: 'system', content: '接待客户' },
    { role: 'user', content: '你好' },
  ],
  onToken() {},
})
const image = 'data:image/png;base64,aGVsbG8='

test('模型管理 · 默认切换、保留加密凭证、重启读取和绑定约束', async (t) => {
  const { config, deps, vendor, gateway, call } = await fixture(t)
  const apiKey = 'fixture-test-key'
  let usedKey: string | undefined
  vendor.post('/chat/completions', (req, res) => {
    usedKey = req.get('authorization')
    res.json({
      choices: [{ message: { content: '欢迎' } }],
      usage: { prompt_tokens: 21, completion_tokens: 2 },
    })
  })
  const first = await call('', { ...config, apiKey }, 'POST', 201)
  const second = await call('', { ...config, name: '另一个' }, 'POST', 201)
  assert.equal(first.active, true)
  assert.equal(second.active, false)
  assert.equal(first.hasKey, true)
  for (const value of [first, await call(''), deps.state, gateway.publicModels()]) {
    assert.equal(JSON.stringify(value).includes(apiKey), false)
  }
  const encrypted = readFileSync(join(deps.dataDir, 'model-keys.json'), 'utf8')
  assert.equal(encrypted.includes(apiKey), false)
  assert.equal(gateway.decrypt(gateway.encrypt('工具密钥')), '工具密钥')
  assert.throws(() => gateway.decrypt('not-valid'))
  await call('/' + second.id + '/activate', {})
  assert.deepEqual(
    deps.state.models.map((m) => m.active),
    [false, true],
  )
  await call('/' + first.id, { name: '新名称', apiKey: '' }, 'PUT')
  const restarted = createGateway(deps)
  const result = await restarted.generate({ ...turn(), modelId: first.id })
  assert.deepEqual(result, { text: '欢迎', inputTokens: 21, outputTokens: 2 })
  assert.equal(usedKey, 'Bearer ' + apiKey)
  await call('/' + second.id + '/deactivate', {})
  await assert.rejects(gateway.generate(turn()), /选择与用途相符/)
  await call('/' + first.id, { clearKey: true }, 'PUT')
  await call('/test', { id: first.id })
  assert.equal(usedKey, undefined)
  deps.state.agents.push({ modelId: first.id } as State['agents'][number])
  await call('/' + first.id, undefined, 'DELETE', 409)
  await call('/' + second.id, undefined, 'DELETE')
  assert.equal(deps.state.models.length, 1)
})

test('凭证隔离 · 更换地址或协议需重填，拒绝套餐密钥、URL 内嵌凭证与远程 HTTP', async (t) => {
  const { call, config, vendor } = await fixture(t)
  let calls = 0
  vendor.use((_req, res) => {
    calls++
    res.sendStatus(401)
  })
  const current = await call('', { ...config, apiKey: 'fixture-only' }, 'POST', 201)
  const path = '/' + current.id
  await call(path, { baseUrl: config.baseUrl + '/other' }, 'PUT', 400)
  await call('/discover', { id: current.id, provider: 'anthropic' }, 'POST', 400)
  await call('/test', { id: current.id, baseUrl: config.baseUrl + '/changed' }, 'POST', 400)
  await call('/test', { ...config, apiKey: 'sk-sp-fake-fixture' }, 'POST', 400)
  for (const baseUrl of [
    'http://example.com',
    'https://service.example/v1?token=demo',
    'https://account@example.com',
    'invalid',
  ])
    await call('', { ...config, baseUrl }, 'POST', 400)
  assert.equal(calls, 0)
  const result = await call('/test', { id: current.id }, 'POST', 502)
  assert.match(result.error, /401/)
  assert.doesNotMatch(result.error, /fixture-only/)
})

test('OpenAI 兼容 · 发现、跨字节 SSE、多模态、Token 用量、测试连接', async (t) => {
  const { call, config, vendor, gateway } = await fixture(t)
  let body: any
  vendor.get('/models', (_req, res) => res.json({ data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }] }))
  vendor.post('/chat/completions', (req, res) => {
    body = req.body
    res.type('text/event-stream')
    const frame = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n')
    const split = frame.indexOf('你') + 1
    res.write(frame.subarray(0, split))
    setImmediate(() => {
      res.write(frame.subarray(split))
      res.write('data: {"choices":[{"delta":{"content":"！"},"finish_reason":"stop"}]}\n\n')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\n')
      res.end('data: [DONE]')
    })
  })
  assert.deepEqual((await call('/discover', { ...config, model: '' })).models, ['a', 'b'])
  const saved = await call('', { ...config, baseUrl: config.baseUrl + '/', vision: true }, 'POST', 201)
  const tokens: string[] = []
  const result = await gateway.generate({ ...turn(), images: [image], onToken: (t) => tokens.push(t) })
  assert.deepEqual(result, { text: '你好！', inputTokens: 20, outputTokens: 3 })
  assert.deepEqual(tokens, ['你好', '！'])
  assert.equal(body.messages[1].content[1].image_url.url, image)
  assert.deepEqual(body.stream_options, { include_usage: true })
  const tested = await call('/test', { id: saved.id })
  assert.equal(tested.text, '你好！')
  assert.ok(tested.latencyMs >= 0)
})

test('Anthropic · 分离系统消息，跳过推理片段，读取最终用量', async (t) => {
  const { call, config, vendor, gateway } = await fixture(t)
  let request: any
  vendor.post('/messages', (req, res) => {
    request = { body: req.body, key: req.get('x-api-key') }
    res.type('text/event-stream')
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'private' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '已收到图片' } },
      { type: 'message_delta', usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
    res.end(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
  })
  await call('', { ...config, provider: 'anthropic', apiKey: 'test-only', vision: true }, 'POST', 201)
  const result = await gateway.generate({ ...turn(), images: [image] })
  assert.equal(request.key, 'test-only')
  assert.equal(request.body.system, '接待客户')
  assert.equal(request.body.messages[0].content[0].source.media_type, 'image/png')
  assert.deepEqual(result, { text: '已收到图片', inputTokens: 9, outputTokens: 4 })
})

test('Ollama · 原生列表、图片与 NDJSON 流解析', async (t) => {
  const { call, config, vendor, gateway } = await fixture(t)
  let payload: any
  vendor.get('/api/tags', (_req, res) => res.json({ models: [{ name: 'local:small' }] }))
  vendor.post('/api/chat', (req, res) => {
    payload = req.body
    res
      .type('application/x-ndjson')
      .end('{"message":{"content":"收到"},"done":false}\n{"done":true,"prompt_eval_count":10,"eval_count":1}')
  })
  const { id } = await call('', { ...config, provider: 'ollama', vision: true }, 'POST', 201)
  assert.deepEqual(await call('/discover', { id }), { models: ['local:small'] })
  assert.deepEqual(await gateway.generate({ ...turn(), images: [image] }), {
    text: '收到',
    inputTokens: 10,
    outputTokens: 1,
  })
  assert.equal(payload.messages[1].images[0], 'aGVsbG8=')
})

test('模型网关 · 流中断、主动取消与超时时不能把部分结果当成功', async (t) => {
  const { call, config, vendor, gateway } = await fixture(t)
  let pending = false
  vendor.post('/chat/completions', (_req, res) => {
    res.type('text/event-stream').write('data: {"choices":[{"delta":{"content":"一部分"}}]}\n\n')
    if (!pending) res.end()
  })
  await call('', { ...config, timeoutMs: 1000 }, 'POST', 201)
  await assert.rejects(gateway.generate(turn()), /意外中断/)
  pending = true
  const controller = new AbortController()
  await assert.rejects(
    gateway.generate({
      ...turn(),
      signal: controller.signal,
      onToken() {
        controller.abort()
      },
    }),
    { name: 'AbortError' },
  )
  await assert.rejects(gateway.generate(turn()), /超时/)
})

test('语音网关 · ASR 与 TTS 分别激活、识别请求和音频返回', async (t) => {
  const { call, config, vendor, deps } = await fixture(t)
  let received = ''
  let speech: any
  vendor.post('/audio/transcriptions', express.raw({ type: 'multipart/form-data' }), (req, res) => {
    received = req.body.toString()
    res.json({ text: '欢迎光临' })
  })
  vendor.post('/audio/speech', (req, res) => {
    speech = req.body
    res.type('audio/mpeg').send(Buffer.from([1, 2, 3]))
  })
  const asr = await call('', { ...config, kind: 'asr' }, 'POST', 201)
  const tts = await call('', { ...config, kind: 'tts', voice: 'demo' }, 'POST', 201)
  assert.deepEqual(
    deps.state.models.map((m) => m.active),
    [true, true],
  )
  assert.equal((await call('/test', { id: asr.id })).ok, true)
  assert.equal((await call('/test', { id: tts.id })).ok, true)
  const result = await call('/transcribe', { data: 'aGVsbG8=', mime: 'audio/webm;codecs=opus' })
  assert.equal(result.text, '欢迎光临')
  assert.match(received, /speech.webm/)
  assert.match(received, /hello/)
  await call('/transcribe', { data: 'aGVsbG8=', mime: 'text/html' }, 'POST', 400)
  assert.deepEqual(await call('/speech', { text: result.text }), Buffer.from([1, 2, 3]))
  assert.equal(speech.voice, 'demo')
  assert.equal(speech.input, result.text)
})

test(
  '真实本机 Ollama · 首次发现、流式生成与持久化取消默认',
  {
    skip: process.env.SERVICECAT_TEST_OLLAMA !== '1',
  },
  async (t) => {
    const deps = temporary(t)
    const gateway = createGateway(deps)
    await gateway.detectLocal()
    const local = deps.state.models.find((m) => m.kind === 'chat' && m.active)
    assert.ok(local, '请先在本机 11434 端口启动 Ollama 并准备本地对话模型')
    const tokens: string[] = []
    const result = await gateway.generate({
      ...turn(),
      messages: [{ role: 'user', content: '请只回复“连接成功”。' }],
      onToken: (text) => tokens.push(text),
    })
    assert.equal(result.text, tokens.join(''))
    assert.ok(result.inputTokens && result.outputTokens && tokens.length)
    t.diagnostic(
      `${local.model} · ${result.text.slice(0, 50)} · 输入 ${result.inputTokens} / 输出 ${result.outputTokens}`,
    )
    deps.state.models = []
    await createGateway(deps).detectLocal()
    assert.deepEqual(deps.state.models, [])
  },
)

test('工作区重启 · SQLite 恢复配置与默认模型，状态接口及追踪均不携带凭证', async (t) => {
  const { openStore } = await import('../server/store.ts')
  const { dataDir } = temporary(t)
  let header = ''
  const vendor = express().post('/chat/completions', (req, res) => {
    header = req.get('authorization') || ''
    res.json({ choices: [{ message: { content: '已恢复' } }] })
  })
  const baseUrl = await serve(t, vendor)
  const key = 'fixture-for-restart'
  const first = openStore(dataDir, false)
  try {
    const gateway = createGateway({ ...first, dataDir })
    const host = await serve(t, express().use(express.json()).use('/models', gateway.router))
    const response = await fetch(host + '/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', baseUrl, model: 'demo', name: '工作区模型', apiKey: key }),
    })
    assert.equal(response.status, 201)
  } finally {
    first.close()
  }
  const second = openStore(dataDir, false)
  try {
    assert.equal(second.state.models[0].active, true)
    assert.equal(second.state.models[0].hasKey, true)
    assert.ok(second.state.events.some((e) => e.type === 'model.created'))
    assert.ok(!JSON.stringify(second.state).includes(key))
    const gateway = createGateway({ ...second, dataDir })
    const result = await gateway.generate(turn())
    assert.equal(result.text, '已恢复')
    assert.equal(header, 'Bearer ' + key)
  } finally {
    second.close()
  }
})

test(
  'Rust 本机语音 · 系统语音合成、Whisper 识别、Studio 处理订单',
  {
    skip: process.env.SERVICECAT_TEST_VOICE !== '1',
    timeout: 120000,
  },
  async (t) => {
    const { request } = await import('@playwright/test')
    const { createApp } = await import('../server/app.ts')
    const { dataDir } = temporary(t)
    const service = await createApp({ dataDir, demos: false, detect: false })
    t.after(() => service.close())
    const host = await serve(t, service.app)
    const client = await request.newContext({ baseURL: host })
    t.after(() => client.dispose())
    const password = readFileSync(join(dataDir, 'admin-password'), 'utf8').trim()
    assert.ok((await client.post('/api/auth/login', { data: { name: 'admin', password } })).ok())
    const port = Number(process.env.SERVICECAT_VOICE_PORT || 4321)
    async function post(path: string, body: unknown) {
      const response = await client.post('/api/' + path, { data: body as object })
      if (!response.ok()) assert.fail(await response.text())
      return response
    }
    for (const [kind, model] of [
      ['asr', 'whisper-base'],
      ['tts', 'macos-say'],
    ]) {
      await post('models', {
        kind,
        model,
        name: model,
        provider: 'openai',
        voice: 'Tingting',
        active: true,
        baseUrl: 'http://127.0.0.1:' + port + '/v1',
      })
    }
    const audio = await post('models/speech', { text: '你好，请帮我查询一下昨天的订单。' })
    const data = (await audio.body()).toString('base64')
    const { text } = await (
      await post('models/transcribe', {
        data,
        mime: (audio.headers()['content-type'] || 'audio/wav').split(';')[0],
      })
    ).json()
    t.diagnostic('实际识别结果 · ' + text)
    assert.match(text, /昨[天日].*订单/)
    const { id } = await (
      await post('sessions', { agentId: service.store.state.agents[0].id, channel: 'voice' })
    ).json()
    await post('sessions/' + id + '/messages', { text })
    const session = service.store.state.sessions.find((s) => s.id === id)
    assert.ok(session)
    assert.ok(session.intents.some((i) => i.type === 'order.query'))
    assert.ok(session.messages.some((m) => m.role === 'assistant'))
  },
)

test('网关以累计总数为准，缺项用本地文本补齐，不将上一轮的用量带到新一轮', async (t) => {
  const { call, config, vendor, gateway } = await fixture(t)
  const reports = [{ total_tokens: 21 }, { completion_tokens: 0 }, undefined]
  vendor.post('/chat/completions', (_req, res) => {
    res.type('text/event-stream')
    res.write('data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\n')
    const usage = reports.shift()
    if (usage) res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n')
    res.end('data: [DONE]')
  })
  await call('', config, 'POST', 201)
  for (const expected of [
    { input: 20, output: 1, total: 21, estimated: ['input', 'output'] },
    { input: 15, output: 0, total: 15, estimated: ['input', 'total'] },
    { input: 15, output: 1, total: 16, estimated: ['input', 'output', 'total'] },
  ]) {
    const result = await gateway.generate(turn())
    assert.equal(result.inputTokens, expected.input)
    assert.equal(result.outputTokens, expected.output)
    assert.deepEqual(result.usage, expected)
    assert.deepEqual(structuredClone(result).usage, expected)
  }
})
