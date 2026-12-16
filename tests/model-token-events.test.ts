import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import express from 'express'
import { createGateway } from '../server/gateway.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { environment, credential } from './httpFixture.ts'
import type { EventRecord } from '../shared.ts'
import type { TokensReport } from '../usage.ts'

test('对话、提示词双评、证据分析和运营助手使用上游实报并标记本地估算，失败不入账', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const apiKey = credential()
  const answers = [
    { content: '已收到', usage: { prompt_tokens: 0 } },
    { content: '错误请求', status: 503 },
    { content: '线上', usage: { prompt_tokens: 0, completion_tokens: 0 } },
    { content: '候选', usage: { total_tokens: 39 } },
    { content: '[]' },
    {
      content: JSON.stringify({ target: 'guide', summary: '请指定需要调整的参数。', changes: [] }),
      usage: { completion_tokens: 6, total_tokens: 45 },
    },
  ]
  const app = express().use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    if (req.get('authorization') !== 'Bearer ' + apiKey) return res.sendStatus(401)
    const answer = answers.shift()
    if (!answer || answer.status) return res.status(answer?.status ?? 500).send({ error: apiKey })
    res.json({
      choices: [{ message: { role: 'assistant', content: answer.content }, finish_reason: 'stop' }],
      usage: answer.usage,
    })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const baseUrl = 'http://127.0.0.1:' + addr.port + '/v1'
  const { id: modelId } = await admin.call(
    '/models',
    {
      provider: 'openai',
      kind: 'chat',
      model: 'test-tokens',
      name: '本机测试',
      baseUrl,
      apiKey,
      active: true,
      stream: false,
    },
    201,
  )
  const { id } = await guest.call('/sessions', {}, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('你好')
  await send('你喜欢什么颜色')
  const root = '/quality/prompts/mia'
  const { live } = await admin.call(root)
  const preview = await admin.call(root + '/preview', {
    ...live,
    text: '确认一下',
    scene: 'greeting',
    model: true,
  })
  assert.equal(preview.live.totalTokens, 0)
  assert.equal(preview.candidate.totalTokens, 39)
  assert.equal(preview.candidate.inputTokens + preview.candidate.outputTokens, 39)
  assert.deepEqual(preview.candidate.estimatedTokens, ['input', 'output'])
  assert.ok(!Object.hasOwn(preview.live, 'estimatedTokens'))
  await admin.call('/evidence/assist', {
    run: '本机测试',
    rows: [{ sampleId: 'a', spoken: '样本' }],
    confirm: true,
  })
  const suggested = await admin.call('/copilot/suggest', {
    prompt: '怎么调整？',
    context: 'quality',
    lang: 'zh-CN',
    modelId,
  })
  assert.deepEqual(suggested.usage, { input: 39, output: 6, total: 45, estimated: ['input'] })
  assert.equal(answers.length, 0)
  const inspect = (events: EventRecord[]) => {
    const completed = events.filter((e) => e.type === 'model.completed')
    const failed = events.filter((e) => e.type === 'model.failed')
    assert.ok(!events.some((e) => e.type === 'model.first_token'))
    assert.equal(completed.length, 5)
    assert.equal(failed.length, 1)
    for (const e of [...completed, ...failed]) {
      assert.equal(e.data.modelId, modelId)
      assert.equal(e.data.provider, 'openai')
      assert.equal(e.data.model, 'test-tokens')
      assert.ok(typeof e.data.durationMs === 'number' && e.data.durationMs >= 0)
      assert.ok(!JSON.stringify(e).includes(apiKey))
      assert.ok(!JSON.stringify(e).includes(baseUrl))
    }
    const chat = completed.find((e) => e.sessionId === id)!.data
    assert.equal(chat.inputTokens, 0)
    assert.ok(Number(chat.outputTokens) > 0)
    assert.deepEqual(chat.estimatedTokens, ['output', 'total'])
    assert.equal(chat.totalTokens, chat.outputTokens)
    const analysis = completed.find((e) => e.data.scene === 'evidence')!.data
    assert.deepEqual(analysis.estimatedTokens, ['input', 'output', 'total'])
    assert.ok(Number(analysis.inputTokens) > 0)
    assert.equal(analysis.outputTokens, 1)
    assert.equal(analysis.totalTokens, Number(analysis.inputTokens) + 1)
    const copilot = completed.find((e) => e.data.scene === 'copilot')!.data
    assert.deepEqual(
      [copilot.inputTokens, copilot.outputTokens, copilot.totalTokens, copilot.estimatedTokens],
      [39, 6, 45, ['input']],
    )
    const prompts = completed.filter((e) => e.data.source === 'prompt.preview')
    assert.deepEqual(
      prompts.map(({ data: d }) => [d.inputTokens, d.outputTokens, d.totalTokens, d.estimatedTokens]),
      [
        [0, 0, 0, undefined],
        [preview.candidate.inputTokens, preview.candidate.outputTokens, 39, ['input', 'output']],
      ],
    )
    assert.equal(failed[0].sessionId, id)
    assert.ok(!Object.hasOwn(failed[0].data, 'totalTokens'))
  }
  inspect(env.store.state.events)
  const report = await admin.call('/usage/tokens')
  assert.equal(
    report.rows.reduce((n: number, row: { count: number }) => n + row.count, 0),
    5,
  )
  assert.deepEqual((await admin.call('/state')).modelUsage, [
    { id: modelId, model: 'test-tokens', count: 5, input: 0, output: 6 },
  ])
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), report)
  inspect(env.store.state.events)
})

test('请求流式但收到整包时不计首字，只有 SSE 文本增量记一次且先于完成', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const requests: boolean[] = []
  const app = express().use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    requests.push(req.body.stream)
    const complete = { choices: [{ message: { content: '一次返回' }, finish_reason: 'stop' }] }
    if (requests.length === 1) return res.json(complete)
    res.type('text/event-stream')
    if (requests.length === 2) return res.end('data: ' + JSON.stringify(complete) + '\n\ndata: [DONE]\n\n')
    res.write('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n')
    res.write('data: {"choices":[{"delta":{"content":"首段"}}]}\n\n')
    res.end('data: {"choices":[{"delta":{"content":"末段"}}]}\n\ndata: [DONE]\n\n')
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  await admin.call(
    '/models',
    {
      provider: 'openai',
      kind: 'chat',
      model: 'first-token',
      name: '首字测试',
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
      active: true,
      stream: true,
    },
    201,
  )
  const { id } = await guest.call('/sessions', {}, 201)
  const events = (type: string) => env.store.state.events.filter((e) => e.sessionId === id && e.type === type)
  for (const [index, reply] of ['一次返回', '一次返回', '首段末段'].entries()) {
    await guest.call('/sessions/' + id + '/messages', { text: '你好' })
    const session = env.store.state.sessions.find((s) => s.id === id)!
    assert.equal(session.messages.at(-1)?.text, reply)
    assert.equal(events('model.completed').length, index + 1)
    assert.equal(events('model.first_token').length, index === 2 ? 1 : 0)
  }
  assert.deepEqual(requests, [true, true, true])
  const first = events('model.first_token')[0]
  const last = events('model.completed').find((e) => e.traceId === first.traceId)
  assert.ok(last && first.intentId === last.intentId)
  assert.ok(typeof first.data.durationMs === 'number' && first.data.durationMs >= 0)
  assert.ok(typeof last.data.durationMs === 'number' && first.data.durationMs <= last.data.durationMs)
})

test('流式首字和整次响应共用计时起点，写盘与响应完成后的本地分词均不计入', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-model-timing-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const state = seed(false)
  state.sessions.push({
    id: 's',
    name: '计时',
    status: 'active',
    agentId: 'mia',
    channel: 'chat',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    intents: [],
    messages: [],
  })
  state.models = [
    {
      id: 'fixture',
      name: '计时模型',
      model: 'test',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      active: true,
      kind: 'chat',
      stream: true,
      hasKey: false,
      maxTokens: 100,
      timeoutMs: 5000,
    },
  ]
  const gateway = createGateway({ state, dataDir, save() {} })
  const epoch = Date.now()
  let clock = 0,
    saving = false,
    measured = false,
    reported = false
  const metrics: number[] = []
  t.mock.method(Date, 'now', () => epoch + clock)
  t.mock.method(performance, 'now', () => clock)
  t.mock.method(globalThis, 'fetch', async () => {
    clock += 7
    const usage = reported ? 'data: {"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n' : ''
    const first = 'data: {"choices":[{"delta":{"content":"首"}}]}\n\n'
    const end = 'data: {"choices":[{"delta":{"content":"尾"}}]}\n\n'
    return new Response(first + end + usage + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const post = Worker.prototype.postMessage
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, message: unknown) {
    measured = true
    clock += 500
    post.call(this, message)
  })
  const runtime = createRuntime({
    state,
    generate: gateway.generate,
    decrypt: (x) => x,
    save() {
      if (saving) clock += 300
      saving = false
    },
    stream(_id, _message, text) {
      if (text === '首') clock += 13
    },
    emit(type, _id, data) {
      if (type === 'model.started') saving = true
      if (type === 'model.first_token' || type === 'model.completed') metrics.push(Number(data?.durationMs))
    },
  })
  t.after(() => runtime.close())
  await runtime.send('s', '你好')
  assert.equal(measured, true)
  assert.deepEqual(metrics, [7, 20])
  reported = true
  measured = false
  await runtime.send('s', '再问一个问题')
  assert.equal(measured, false)
  assert.deepEqual(metrics, [7, 20, 7, 20])
  assert.equal(clock, 1140)
})

test('同一配置切换模型后按实际模型记账，SSE 错误尾帧不入账且不泄露上游消息', async (t) => {
  const env = await environment(t)
  const server = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      const name = req.body.model
      res.type('text/event-stream')
      res.write('data: {"choices":[{"delta":{"content":"答复"}}]}\n\n')
      if (name === 'failed') {
        res.write('data: {"usage":{"prompt_tokens":100,"completion_tokens":250}}\n\n')
        res.write('event: error\ndata: {"message":"UPSTREAM_PRIVATE"}\n\n')
      } else {
        const usage =
          name === 'alpha'
            ? { prompt_tokens: 7, completion_tokens: 3 }
            : { completion_tokens: 5, total_tokens: 37 }
        res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
        res.write('data: {"choices":[],\ndata: "usage":' + JSON.stringify(usage) + '}\n\n')
      }
      res.end('data: [DONE]\n\n')
    })
    .listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const { admin, guest } = env
  const { id } = await admin.call(
    '/models',
    {
      provider: 'openai',
      kind: 'chat',
      model: 'alpha',
      name: '可编辑模型',
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
      active: true,
      stream: true,
    },
    201,
  )
  const session = await guest.call('/sessions', {}, 201)
  const send = () => guest.call('/sessions/' + session.id + '/messages', { text: '你好' })
  await send()
  for (const model of ['beta', 'failed', 'alpha']) {
    await admin.call('/models/' + id, { model }, 200, 'PUT')
    await send()
  }
  const events = env.store.state.events.filter((e) => e.sessionId === session.id)
  assert.deepEqual(
    events.filter((e) => e.type === 'model.completed').map((e) => e.data.model),
    ['alpha', 'beta', 'alpha'],
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'model.failed').map((e) => e.data.model),
    ['failed'],
  )
  assert.ok(!JSON.stringify(events).includes('UPSTREAM_PRIVATE'))
  const report: TokensReport = await admin.call('/usage/tokens')
  assert.deepEqual(
    report.rows.map((r) => [r.id, r.model, r.count, r.input, r.output, r.total, r.mixed]),
    [
      [id, 'alpha', 2, 14, 6, 20, 0],
      [id, 'beta', 1, 32, 5, 37, 1],
    ],
  )
  const cross = await admin.call('/usage/tokens?scope=all')
  assert.deepEqual(
    cross.rows,
    report.rows.map((r) => ({ ...r, tenantId: 'default' })),
  )
  assert.deepEqual((await admin.call('/state')).modelUsage, [
    { id, model: 'alpha', count: 3, input: 14, output: 11 },
  ])
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), report)
  assert.deepEqual(await admin.call('/usage/tokens?scope=all'), cross)
})
