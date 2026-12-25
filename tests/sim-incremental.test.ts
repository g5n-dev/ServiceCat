import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { realtimeTurn } from '../server/realtime.ts'
import { pcmWave } from '../server/pcm.ts'
import { realtimeStream } from '../server/realtimeStream.ts'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { buildTurns } from '../turns.ts'
import { orchestration } from '../turnOrchestration.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return '127.0.0.1:' + address.port
}

test('媒体队列的高低水位独立于设备确认，取消唤醒等待并释放压力', async () => {
  const events: string[] = []
  const q = realtimeStream({
    pause: () => events.push('pause'),
    resume: () => events.push('resume'),
    cancel: () => events.push('cancel'),
  })
  for (let n = 0; n < 64; n++) q.push(Buffer.alloc(1024, n))
  assert.deepEqual(events, ['pause'])
  const controller = new AbortController()
  let frames = 0
  const writing = q.reader.pump(controller.signal, async (part) => {
    assert.equal(part[0], frames++)
    if (frames === 48) assert.deepEqual(events, ['pause', 'resume'])
  })
  await new Promise<void>((done) => setImmediate(done))
  controller.abort()
  await assert.rejects(writing, { name: 'AbortError' })
  assert.equal(frames, 64)
  assert.equal(q.reader.peakBytes(), 65536)
  assert.deepEqual(events, ['pause', 'resume', 'cancel'])
  assert.deepEqual(await q.reader.result, { status: 'cancelled' })
})

for (const scenario of [
  'complete',
  'interrupt',
  'hangup',
  'failed',
  'parallel',
  'discarded',
  'late',
  'no-asr',
  'gap',
] as const)
  test(
    '实时音频 · ' + scenario + ' · 收到首帧后模型才允许结束，终端只接收已选流',
    { timeout: 10000 },
    async (t) => {
      const parallel = scenario === 'parallel' || scenario === 'discarded'
      const openai = scenario === 'complete' || parallel
      const dataDir = mkdtempSync(join(tmpdir(), 'sim-delta-'))
      const token = randomUUID()
      let decide!: () => void
      const asrReady = new Promise<void>((resolve) => {
        decide = resolve
      })
      const model = createServer(async (req, res) => {
        req.resume()
        if (req.url === '/v1/audio/transcriptions') {
          await asrReady
          res.setHeader('content-type', 'application/json')
          return res.end(JSON.stringify({ text: '您好' }))
        }
        res.setHeader('content-type', 'audio/mpeg')
        res.end(Buffer.alloc(8, 42))
      })
      const url = await listen(model)
      const provider = new WebSocketServer({ server: model })
      let start!: () => void, cancel!: () => void
      const created = new Promise<void>((r) => {
        start = r
      })
      const cancelled = new Promise<void>((r) => {
        cancel = r
      })
      let firstUpload!: () => void
      const uploading = new Promise<void>((r) => {
        firstUpload = r
      })
      let requested = false
      let peer!: WebSocket
      const push = (type: string, fields: object = {}) => peer.send(JSON.stringify({ type, ...fields }))
      const delta = (payload: Buffer) =>
        push(openai ? 'response.output_audio.delta' : 'response.audio.delta', {
          delta: payload.toString('base64'),
        })
      provider.on('connection', (ws) => {
        peer = ws
        ws.on('message', (raw) => {
          const { type } = JSON.parse(String(raw))
          if (type === 'session.update') push('session.updated')
          if (type === 'input_audio_buffer.append') firstUpload()
          if (type === 'response.create') {
            requested = true
            if (scenario === 'no-asr') push('conversation.item.input_audio_transcription.failed')
            else if (scenario !== 'late')
              push('conversation.item.input_audio_transcription.completed', {
                transcript: scenario === 'discarded' ? '喂' : '您好',
              })
            delta(Buffer.alloc(2048, 11))
            start()
          }
          if (type === 'response.cancel') {
            cancel()
            // A previously queued model frame can still arrive with the cancellation.
            delta(Buffer.alloc(48, 25))
            push('response.done', { response: { status: 'cancelled' } })
          }
        })
      })
      const prefix = openai ? 'SERVICECAT_REALTIME_' : 'SERVICECAT_DASHSCOPE_REALTIME_'
      for (const [name, value] of Object.entries({
        SERVICECAT_SIM_DEVICES: JSON.stringify([
          {
            id: 'direct',
            tenant: 'default',
            agentId: 'mia',
            token,
            autoAnswer: true,
            engine: parallel ? 'parallel' : 'realtime',
            provider: openai ? 'openai' : 'dashscope',
          },
        ]),
        [prefix + 'KEY']: randomUUID(),
        [prefix + 'URL']: 'ws://' + url + '/?model=' + (openai ? 'gpt-realtime' : 'qwen3-omni-audio'),
        SERVICECAT_REALTIME_INCREMENTAL: '1',
      })) {
        const prev = process.env[name]
        process.env[name] = value
        t.after(() => {
          if (prev === undefined) delete process.env[name]
          else process.env[name] = prev
        })
      }
      const service = await createApp({ dataDir, detect: false, demos: false })
      const state = service.store.state
      state.interruption.mode = 'immediate'
      if (parallel)
        for (const kind of ['asr', 'tts'] as const)
          state.models.push({
            id: kind,
            name: kind,
            kind,
            model: kind,
            active: true,
            baseUrl: 'http://' + url + '/v1',
            hasKey: false,
            stream: false,
            timeoutMs: 4000,
            provider: 'openai',
            maxTokens: 100,
          })
      const server = createServer(service.app)
      const root = await listen(server)
      const stop = mountVoice(server, service)
      const socket = new WebSocket('ws://' + root + '/api/sim/direct/stream', {
        headers: {
          authorization: 'Bearer ' + token,
          'X-ServiceCat-Media': 'flow-v1',
          'X-ServiceCat-Audio': 'pcm24-v1',
        },
      })
      t.after(() => {
        decide()
        socket.terminate()
        stop()
        for (const ws of provider.clients) ws.terminate()
        provider.close()
        for (const item of [model, server]) {
          item.closeAllConnections()
          item.close()
        }
        service.close()
        rmSync(dataDir, { force: true, recursive: true })
      })
      const messages = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(7000) })
      async function next() {
        const m = await messages.next()
        assert.ok(!m.done)
        return m.value[1] ? m.value[0] : JSON.parse(String(m.value[0]))
      }
      assert.equal((await next()).type, 'ready')
      socket.send(JSON.stringify({ type: 'capabilities', pause: true }))
      socket.send(JSON.stringify({ type: 'ring' }))
      const { callId } = await next()
      assert.equal((await next()).type, 'answer')
      const report = (type: string, fields: object = {}) =>
        socket.send(JSON.stringify({ type, callId, ...fields }))
      report('connected')
      assert.equal((await next()).type, 'stream')
      for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640, 17))
      if (!parallel) {
        // Send no silence until the model has received live audio.
        await uploading
        assert.equal(requested, false)
        if (scenario === 'gap') {
          const closed = once(peer, 'close')
          report('gap', { dropped: 1 })
          await closed
          assert.equal(requested, false)
          assert.equal(state.sessions[0].messages.length, 0)
          return
        }
      }
      for (let i = 4; i < 28; i++) socket.send(Buffer.alloc(640))
      for (let i = 1; i <= 7; i++) assert.equal((await next()).frames, i * 4)
      await created
      if (parallel) {
        // No speculative play, even when a PCM delta and real-time ASR already arrived.
        for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640))
        assert.equal((await next()).frames, 32)
        decide()
      }
      const play = await next()
      assert.equal(play.type, 'play')
      const first = await next()
      const session = state.sessions[0]
      if (scenario === 'discarded') {
        await cancelled
        assert.equal(play.mime, 'audio/mpeg')
        assert.deepEqual(first, Buffer.alloc(8, 42))
        assert.equal((await next()).type, 'playEnd')
        assert.equal(session.messages[0].caseInfo?.voiceRouting?.reason, 'disagreement')
        return
      }
      assert.deepEqual(first, Buffer.alloc(2048, 11))
      assert.equal(play.mime, 'audio/pcm;rate=24000')
      assert.deepEqual(
        session.messages.map((m) => m.role),
        ['user'],
      )
      const ack = (bytes: number) => report('consumed', { clipId: play.clipId, bytes })
      ack(first.length)
      function hangup() {
        return new Promise<string[]>((resolve) => {
          service.store.commitListeners.add((events) => {
            if (events.some((e) => e.type === 'session.end')) resolve(events.map((e) => e.type))
          })
          report('ended')
        })
      }
      if (scenario === 'hangup') {
        assert.equal(orchestration(buildTurns(state)[0]).kind, 'pending')
        const committed = await hangup()
        await cancelled
        assert.ok(committed.includes('runtime.interrupted'))
        assert.equal(session.messages.length, 1)
        assert.equal(session.messages[0].caseInfo?.orchestration?.reason, 'end')
        assert.equal(orchestration(buildTurns({ ...state, events: [] })[0]).kind, 'interrupt')
        assert.equal(
          state.events.filter((e) => e.type === 'runtime.interrupted' && e.data.generation).length,
          1,
        )
        return
      }
      if (scenario === 'interrupt') {
        report('barge', { clipId: play.clipId, stopMs: 1 })
        assert.equal((await next()).type, 'stop')
        await cancelled
        for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640))
        assert.equal((await next()).frames, 32)
        assert.equal(session.messages.length, 1)
        assert.equal(session.messages[0].caseInfo?.interrupted, true)
        return
      }
      if (scenario === 'failed') {
        push('response.done', { response: { status: 'failed' } })
        assert.equal((await next()).type, 'hangup')
        assert.equal(session.messages.length, 1)
        assert.equal(state.events.filter((e) => e.type === 'response.generated').length, 0)
        assert.equal(orchestration(buildTurns(state)[0]).kind, 'failed')
        return
      }
      delta(Buffer.alloc(2048, 22))
      assert.deepEqual(await next(), Buffer.alloc(2048, 22))
      ack(4096)
      push(openai ? 'response.output_audio_transcript.done' : 'response.audio_transcript.done', {
        transcript: '您好，请讲',
      })
      push('response.done', { response: { status: 'completed' } })
      assert.deepEqual(await next(), { type: 'playEnd', bytes: 4096, clipId: play.clipId, callId })
      if (scenario === 'late') {
        // playEnd and BOTH device chunks have arrived before the ASR result.
        assert.equal(session.messages[0].text, '')
        const closed = once(peer, 'close')
        push('conversation.item.input_audio_transcription.completed', { transcript: '您好' })
        await closed
      }
      assert.deepEqual(
        session.messages.map((m) => m.text),
        [scenario === 'no-asr' ? '' : '您好', '您好，请讲'],
      )
      assert.equal(
        state.events.filter((e) => e.type === 'response.generated' && e.data.incremental).length,
        1,
      )
      report('played', { clipId: play.clipId })
      await hangup()
      assert.equal(orchestration(buildTurns(state)[0]).kind, 'yield')
    },
  )

test('待仲裁流超限即淘汰，不等同一连接里排在后面的 ASR，也不泄漏音频', { timeout: 5000 }, async (t) => {
  const model = createServer()
  const server = new WebSocketServer({ server: model })
  const names = ['SERVICECAT_REALTIME_URL', 'SERVICECAT_REALTIME_KEY']
  const original = names.map((k) => process.env[k])
  t.after(() => {
    names.forEach((k, i) => {
      if (original[i] === undefined) delete process.env[k]
      else process.env[k] = original[i]
    })
    for (const ws of server.clients) ws.terminate()
    server.close()
    model.close()
  })
  process.env.SERVICECAT_REALTIME_URL = 'ws://' + (await listen(model)) + '/?model=mock'
  process.env.SERVICECAT_REALTIME_KEY = 'mock'
  const bursts = [[65538], [32768, 32768, 2], [32768, 32768]]
  server.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const { type } = JSON.parse(String(raw))
      if (type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }))
      if (type !== 'response.create') return
      for (const n of bursts.shift()!) {
        ws.send(JSON.stringify({ type: 'response.audio.delta', delta: Buffer.alloc(n).toString('base64') }))
      }
      ws.send(
        JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: '你好' }),
      )
    }),
  )
  const candidate = () =>
    realtimeTurn(pcmWave(3200), AbortSignal.timeout(3000), 'openai', [], true, undefined, true)
  await assert.rejects(candidate(), /未返回有效回复/)
  await assert.rejects(candidate(), /未返回有效回复/)
  const admitted = await candidate()
  assert.ok('stream' in admitted)
  assert.equal(admitted.stream.peakBytes(), 65536)
  admitted.stream.cancel()
})
