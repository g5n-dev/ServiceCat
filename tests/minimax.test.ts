import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { environment, credential } from './httpFixture.ts'
import { streamSpeech, speech } from '../server/model-transport.ts'
import { MINIMAX_TTS_MODELS, MINIMAX_ENDPOINTS, MINIMAX_VOICE } from '../models.ts'

const event = (status: number, audio?: string) =>
  'data: ' + JSON.stringify({ data: { status, audio }, base_resp: { status_code: 0 } }) + '\r\n\r\n'

test('MiniMax 级联合成按块交付，终帧不重复、限制输出、拒绝半包和错误码', async (t) => {
  const key = credential()
  const received: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const data = JSON.parse(body)
    received.push({ url: req.url, auth: req.headers.authorization, data })
    res.setHeader('content-type', 'text/event-stream')
    if (data.text === 'error')
      return res.end(
        'data: ' + JSON.stringify({ base_resp: { status_code: 1001, status_msg: key } }) + '\n\n',
      )
    if (data.text === 'bad') return res.end(event(1, '00Z0'))
    if (data.text === 'truncated') return res.end(event(1, '00'))
    if (data.text === 'single') return res.end(event(2, '00FF'))
    const first = event(1, '1234')
    res.write(first.slice(0, 10))
    res.write(first.slice(10))
    if (data.text === 'abort') return
    res.end(event(1, 'abCD') + event(2, '1234abcd'))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const connection = {
    key,
    config: {
      provider: 'minimax' as const,
      kind: 'tts' as const,
      model: MINIMAX_TTS_MODELS[0],
      id: 'test',
      name: 'MiniMax',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      voice: MINIMAX_VOICE,
      active: true,
      hasKey: true,
      stream: true,
      timeoutMs: 3000,
      maxTokens: 100,
    },
  }
  const abort = new AbortController()
  const output: string[] = []
  const result = await streamSpeech(connection, 'ok', abort.signal, async (data, mime, deadline) => {
    assert.equal(mime, 'audio/mpeg')
    deadline.throwIfAborted()
    output.push(Buffer.from(data).toString('hex'))
  })
  assert.deepEqual(output, ['1234', 'abcd'])
  assert.deepEqual(result, { bytes: 4, mime: 'audio/mpeg' })
  assert.deepEqual(received[0], {
    url: '/v1/t2a_v2',
    auth: 'Bearer ' + key,
    data: {
      model: MINIMAX_TTS_MODELS[0],
      text: 'ok',
      stream: true,
      stream_options: { exclude_aggregated_audio: true },
      output_format: 'hex',
      voice_setting: { voice_id: MINIMAX_VOICE },
      audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
    },
  })
  assert.deepEqual((await speech(connection, 'single', abort.signal)).audio, Buffer.from([0, 255]))
  await assert.rejects(speech(connection, 'bad', abort.signal), /音频帧无效/)
  await assert.rejects(speech(connection, 'truncated', abort.signal), /意外中断/)
  await assert.rejects(
    speech(connection, 'error', abort.signal),
    (e) => e instanceof Error && e.message.includes('合成失败') && !e.message.includes(key),
  )
  await assert.rejects(
    streamSpeech(connection, 'ok', abort.signal, () => {}, 3),
    /过长/,
  )
  await assert.rejects(
    streamSpeech(connection, 'abort', abort.signal, () => abort.abort()),
    /abort/i,
  )
})

test('仅指定 TTS 用途与可信 MiniMax 地址可保存，密钥受地址和协议约束', async (t) => {
  const { admin } = await environment(t)
  const model = {
    name: '级联合成',
    provider: 'minimax',
    kind: 'tts',
    apiKey: credential(),
    model: MINIMAX_TTS_MODELS[0],
    baseUrl: MINIMAX_ENDPOINTS[0],
  }
  for (const patch of [
    { provider: 'minimax', kind: 'asr' },
    { kind: 'chat' },
    { baseUrl: 'https://other.example/v1' },
    { apiKey: '' },
    { model: 'x' },
    { voice: ' ' },
  ])
    await admin.call('/models', { ...model, ...patch }, 400)
  const saved = await admin.call('/models', model, 201)
  assert.equal(saved.voice, MINIMAX_VOICE)
  assert.equal(saved.hasKey, true)
  assert.equal(saved.stream, true)
  assert.ok(!JSON.stringify(saved).includes(model.apiKey))
  await admin.call('/models/' + saved.id, { baseUrl: MINIMAX_ENDPOINTS[1] }, 400, 'PUT')
})
