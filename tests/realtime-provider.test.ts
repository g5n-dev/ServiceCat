import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { realtimeConfigured, realtimeTurn, type RealtimeProvider } from '../server/realtime.ts'
import { pcmWave } from '../server/gateway.ts'

function set(t: TestContext, name: string, value: string) {
  const old = process.env[name]
  process.env[name] = value
  t.after(() => {
    if (old === undefined) delete process.env[name]
    else process.env[name] = old
  })
}

async function provider(t: TestContext, type: RealtimeProvider, model: string) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const prefix = type === 'dashscope' ? 'SERVICECAT_DASHSCOPE_REALTIME_' : 'SERVICECAT_REALTIME_'
  set(t, prefix + 'URL', 'ws://127.0.0.1:' + address.port + '/realtime?model=' + model)
  set(t, prefix + 'KEY', 'local-test')
  set(t, prefix + 'VOICE', 'voice-a')
  return server
}
function send(peer: WebSocket, type: string, data: object = {}) {
  peer.send(JSON.stringify({ type, ...data }))
}

for (const model of ['gpt-realtime', 'qwen3-omni-flash-realtime', 'qwen3.5-omni-flash-realtime']) {
  const service = model.startsWith('gpt') ? 'openai' : 'dashscope'
  const openai = service === 'openai'
  test(model + ' · 手动提交，晚到的识别结果仍与同轮分块合并', { timeout: 5000 }, async (t) => {
    const server = await provider(t, service, model)
    const events: string[] = []
    const history: string[] = []
    const lengths: number[] = []
    server.on('connection', (ws, req) => {
      assert.equal(req.headers.authorization, 'Bearer local-test')
      ws.on('message', (data) => {
        const { type, session, audio, item } = JSON.parse(String(data))
        events.push(type)
        if (type === 'session.update') {
          if (openai) {
            assert.equal(session.audio.input.turn_detection, null)
            assert.equal(session.audio.input.format.rate, 24000)
            assert.equal(session.audio.output.voice, 'voice-a')
          } else {
            assert.equal(session.turn_detection, null)
            assert.equal(session.voice, 'voice-a')
            assert.equal(session.input_audio_transcription.model, 'qwen3-asr-flash-realtime')
            if (model.startsWith('qwen3-')) assert.equal(session.input_audio_format, 'pcm')
            else {
              assert.equal(session.audio.input.format.sample_rate, 16000)
              assert.equal(session.audio.output.format.sample_rate, 24000)
            }
          }
          send(ws, 'session.updated')
          send(ws, 'session.updated')
        }
        if (item) history.push(item.content[0].type)
        if (audio) lengths.push(Buffer.from(audio, 'base64').length)
        if (type === 'response.create') {
          const name = openai ? 'response.output_audio' : 'response.audio'
          send(ws, name + '.delta', { delta: 'AAAAAA==' })
          send(ws, name + '_transcript.delta', { delta: '您好' })
          send(ws, name + '.delta', { delta: 'AAA=' })
          send(ws, 'response.done', { response: { status: 'completed' } })
          send(ws, 'conversation.item.input_audio_transcription.completed', { transcript: ' 你好 ' })
        }
      })
    })
    const result = await realtimeTurn(pcmWave(6400), AbortSignal.timeout(3500), service, [
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '您好' },
    ])
    assert.deepEqual(history, openai ? ['input_text', 'output_text'] : [])
    assert.deepEqual(events.slice(-4), [
      'input_audio_buffer.append',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'response.create',
    ])
    assert.deepEqual(lengths, openai ? [4800, 4800] : [3200, 3200])
    assert.equal(result.audio.length, 50)
    assert.equal(result.audio.readUInt32LE(24), 24000)
    assert.equal(result.transcript, '你好')
    assert.equal(result.text, '您好')
  })
}

test('实时语音拒绝非本机明文、凭据 URL、缺少模型或错误音频', async (t) => {
  set(t, 'SERVICECAT_REALTIME_KEY', 'local-test')
  for (const url of ['ws://example.com?model=foo', 'wss://a:b@example.com?model=q', 'wss://example.com']) {
    set(t, 'SERVICECAT_REALTIME_URL', url)
    assert.equal(realtimeConfigured(), false)
  }
  set(t, 'SERVICECAT_REALTIME_URL', 'wss://example.com?model=foo')
  await assert.rejects(realtimeTurn(pcmWave(3200, 8000), new AbortController().signal), /输入无效/)
})
test('实时语音错误脱敏和主动取消均释放远端连接', { timeout: 5000 }, async (t) => {
  const server = await provider(t, 'openai', 'gpt-realtime')
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    const task = realtimeTurn(pcmWave(6400), controller.signal)
    const [peer] = await once(server, 'connection')
    const closed = once(peer, 'close')
    if (cancel) controller.abort(Error('用户打断'))
    else send(peer, 'error', { error: { message: 'private fixture' } })
    await assert.rejects(task, { message: cancel ? '用户打断' : '实时语音服务未返回有效回复' })
    await closed
  }
})
