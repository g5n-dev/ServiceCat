import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { credential, environment } from './httpFixture.ts'
import { DASHSCOPE_ASR_MODEL } from '../models.ts'

async function fixture(t: TestContext) {
  const context = await environment(t)
  const calls: { auth: string | undefined; body: any }[] = []
  const upstream = express()
  upstream.use(express.json({ limit: '16mb' }))
  const response = { status: 200, body: { output: { text: '请帮我查询订单' } } as unknown }
  upstream.post('/api/v1/services/aigc/multimodal-generation/generation', (req, res) => {
    calls.push({ auth: req.get('authorization'), body: req.body })
    res.status(response.status).json(response.body)
  })
  const server = upstream.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/api/v1'
  const config = {
    name: '百炼听写',
    kind: 'asr',
    provider: 'dashscope',
    apiKey: credential(),
    model: DASHSCOPE_ASR_MODEL,
    baseUrl,
  }
  return { ...context, calls, response, config }
}

const sample = { mime: 'audio/mpeg', data: Buffer.from('test-audio').toString('base64') }

test('百炼 ASR · 测试连接使用静音 WAV，导入录音以 Data URI 和声明的格式发送', async (t) => {
  const { config, admin, calls, response, store } = await fixture(t)
  const saved = await admin.call('/models', { ...config, stream: true }, 201)
  assert.equal(saved.stream, false)
  assert.equal(saved.active, true)
  assert.equal(saved.hasKey, true)
  assert.ok(!('apiKey' in saved))
  response.body = { output: { text: '' } }
  assert.equal((await admin.call('/models/test', { id: saved.id })).ok, true)
  const probe = calls[0].body
  assert.equal(probe.model, 'qwen-audio-3.0-asr-flash')
  assert.deepEqual(probe.parameters, { format: 'wav', language_hints: ['zh'] })
  const wav = probe.input.messages[0].content[0].input_audio.data
  assert.match(wav, /^data:audio\/wav;base64,UklGR/)
  const silence = Buffer.from(wav.split(',')[1], 'base64')
  assert.equal(
    silence.subarray(44).some((v) => v !== 0),
    false,
  )
  response.body = { output: { text: '订单已签收。' } }
  for (const [mime, format] of [
    ['audio/mpeg', 'mp3'],
    ['audio/webm;codecs=opus', 'webm'],
    ['audio/mp4', 'm4a'],
    ['audio/x-wav', 'wav'],
  ]) {
    const result = await admin.call('/models/transcribe', { ...sample, mime, modelId: saved.id })
    assert.deepEqual(result, { text: '订单已签收。' })
    assert.deepEqual(calls.at(-1), {
      auth: 'Bearer ' + config.apiKey,
      body: {
        model: config.model,
        input: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: { data: 'data:audio/' + format + ';base64,' + sample.data },
                },
              ],
            },
          ],
        },
        parameters: { format, language_hints: ['zh'] },
      },
    })
  }
  assert.ok(!JSON.stringify(store.state).includes(config.apiKey))
  assert.ok(!JSON.stringify(store.state.events).includes(sample.data))
})

test('百炼 ASR · 仅限标准工作空间、固定模型与用途，禁用列表、套餐密钥和非标准端点', async (t) => {
  const { admin, config, calls } = await fixture(t)
  const bj = 'https://ws-fixture.cn-beijing.maas.aliyuncs.com/api/v1'
  const sg = 'https://ws-fixture.ap-southeast-1.maas.aliyuncs.com/api/v1'
  for (const baseUrl of [bj, sg]) {
    const saved = await admin.call('/models', { ...config, baseUrl: baseUrl + '/' }, 201)
    assert.equal(saved.baseUrl, baseUrl)
    await admin.call('/models/' + saved.id, { baseUrl: config.baseUrl }, 400, 'PUT')
  }
  for (const patch of [
    { kind: 'tts' },
    { kind: 'chat' },
    { model: 'qwen-plus' },
    { apiKey: '' },
    { apiKey: 'sk-sp-fake' },
    { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1' },
    { baseUrl: 'https://coding.dashscope.aliyuncs.com/api/v1' },
    { baseUrl: bj.replace('https:', 'http:') },
    { baseUrl: bj.replace('.com/', '.com.test/') },
    { baseUrl: bj + '/models' },
    { baseUrl: bj + '?key=fixture' },
    { baseUrl: 'https://example.test/api/v1' },
  ]) {
    await admin.call('/models', { ...config, ...patch }, 400)
  }
  assert.match((await admin.call('/models/discover', config, 400)).error, /固定模型/)
  assert.equal(calls.length, 0)
})

test('百炼 ASR · 跨租户密钥独立，停用恢复后仍使用原加密凭证', async (t) => {
  const { admin, browser, config, calls } = await fixture(t)
  const tenant = browser(false, 'pearl')
  const login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'pearl', name: '珍珠商城', password: login.password }, 201)
  await tenant.call('/auth/login', login)
  const key = credential()
  const primary = await admin.call('/models', config, 201)
  const secondary = await tenant.call('/models', { ...config, apiKey: key }, 201)
  await tenant.call('/models/test', { id: primary.id }, 404)
  await admin.call('/models/test', { id: secondary.id }, 404)
  await tenant.call('/models/' + secondary.id, { apiKey: '', name: '新名称' }, 200, 'PUT')
  await admin.call('/tenants/pearl', { enabled: false }, 200, 'PATCH')
  await admin.call('/tenants/pearl', { enabled: true }, 200, 'PATCH')
  await tenant.call('/auth/login', login)
  await tenant.call('/models/transcribe', sample)
  await admin.call('/models/transcribe', sample)
  assert.deepEqual(
    calls.map((c) => c.auth),
    ['Bearer ' + key, 'Bearer ' + config.apiKey],
  )
  for (const client of [tenant, admin]) {
    const state = JSON.stringify(await client.call('/state'))
    assert.ok(!state.includes(key) && !state.includes(config.apiKey))
  }
})

test('百炼 ASR · 无效录音、体积或 WAV 时长超限本地拒绝，异常响应不回传上游敏感信息', async (t) => {
  const { admin, calls, response, config, store } = await fixture(t)
  const { id } = await admin.call('/models', config, 201)
  await admin.call('/models/test', { id })
  const sampleWav = calls[0].body.input.messages[0].content[0].input_audio.data.split(',')[1]
  const header = Buffer.from(sampleWav, 'base64').subarray(0, 44)
  function clip(samples: number) {
    const audio = Buffer.alloc(44 + samples * 2)
    header.copy(audio)
    audio.writeUInt32LE(audio.length - 8, 4)
    audio.writeUInt32LE(8000, 24)
    audio.writeUInt32LE(16000, 28)
    audio.writeUInt32LE(samples * 2, 40)
    return { data: audio.toString('base64'), mime: 'audio/wav' }
  }
  await admin.call('/models/transcribe', clip(8000 * 300))
  assert.match((await admin.call('/models/transcribe', clip(8000 * 300 + 1), 400)).error, /5 分钟/)
  const cases = [
    { ...sample, data: '' },
    { ...sample, data: 'invalid===' },
    { ...sample, mime: 'text/html' },
    { ...sample, data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') },
  ]
  for (const item of cases) await admin.call('/models/transcribe', item, 400)
  assert.equal(calls.length, 2)
  response.body = {
    code: 'InvalidParameter',
    message: 'sensitive ' + config.apiKey,
    output: { text: config.apiKey },
  }
  for (const status of [401, 429, 500, 200]) {
    response.status = status
    const failure = await admin.call('/models/transcribe', sample, 502)
    assert.ok(!JSON.stringify(failure).includes(config.apiKey))
    if (status !== 200) assert.match(failure.error, new RegExp(String(status)))
  }
  response.body = { output: {} }
  await admin.call('/models/test', { id }, 502)
  assert.ok(!JSON.stringify(store.state.events).includes(config.apiKey))
})
