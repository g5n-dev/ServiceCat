import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import type { SimDevice } from '../sim.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return '127.0.0.1:' + address.port
}

test('语音终端 · 级联问候候选不重复回复或执行任务', { timeout: 30000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-sim-realtime-'))
  const token = randomUUID(),
    skillToken = randomUUID(),
    fallbackToken = randomUUID(),
    cascadeToken = randomUUID(),
    key = randomUUID()
  const discardedAudio = Buffer.from('discarded-audio-v1')
  const discardedText = '未选中的模拟候选回复'
  const discardedTranscript = '改订单-未选中的转写'
  let utterance = '你好',
    transcriptions = 0,
    syntheses = 0,
    answers = 0
  let submitted: Promise<void>, onSubmit: () => void
  const model = createServer(async (req, res) => {
    req.resume()
    if (req.url === '/v1/audio/transcriptions') {
      transcriptions++
      await submitted // Both providers have started. Neither needs to finish first.
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ text: utterance }))
    } else {
      syntheses++
      res.setHeader('content-type', 'audio/mpeg')
      res.end(Buffer.alloc(5))
    }
  })
  const endpoint = await listen(model)
  const provider = new WebSocketServer({ server: model })
  const previous: string[] = []
  let closeLosing!: () => void
  const canceled = new Promise<void>((resolve) => {
    closeLosing = resolve
  })
  provider.on('connection', (peer, req) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    peer.on('message', (data) => {
      const packet = JSON.parse(String(data))
      if (packet.type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }))
      if (packet.type === 'conversation.item.create') previous.push(packet.item.content[0].text)
      if (packet.type !== 'response.create') return
      onSubmit()
      if (utterance === '喂' || utterance === 'waiting') return
      if (utterance === '早上好') {
        peer.send(JSON.stringify({ type: 'error' }))
        return
      }
      if (utterance.includes('订单')) {
        peer.once('close', closeLosing)
        return
      }
      answers++
      const disagreement = utterance === 'hello'
      for (const event of [
        {
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: disagreement ? discardedTranscript : utterance,
        },
        {
          type: 'response.output_audio.delta',
          delta: disagreement ? discardedAudio.toString('base64') : 'AAAAAA==',
        },
        {
          type: 'response.output_audio_transcript.done',
          transcript: disagreement ? discardedText : '你好，请问有什么需要？',
        },
        { type: 'response.done', response: { status: 'completed' } },
      ])
        peer.send(JSON.stringify(event))
    })
  })
  const opts = {
    SERVICECAT_SIM_DEVICES: JSON.stringify([
      {
        tenant: 'default',
        id: 'c',
        token: fallbackToken,
        agentId: 'mia',
        autoAnswer: true,
        engine: 'parallel',
      },
      { tenant: 'default', id: 'a', token, agentId: 'mia', autoAnswer: true, engine: 'realtime' },
      {
        tenant: 'default',
        id: 'd',
        token: cascadeToken,
        agentId: 'mia',
        autoAnswer: true,
        engine: 'cascade',
      },
      {
        tenant: 'default',
        id: 'b',
        token: skillToken,
        agentId: 'mia',
        autoAnswer: true,
        engine: 'parallel',
        arbitrationMs: 500,
        greetings: ['您好', '喂'],
        provider: 'dashscope',
      },
    ]),
    SERVICECAT_REALTIME_KEY: key,
    SERVICECAT_REALTIME_URL: 'ws://' + endpoint + '/?model=test',
    SERVICECAT_DASHSCOPE_REALTIME_KEY: key,
    SERVICECAT_DASHSCOPE_REALTIME_URL: 'ws://' + endpoint + '/?model=qwen',
  }
  for (const [name, value] of Object.entries(opts)) {
    const old = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }
  const service = await createApp({ dataDir, detect: false, demos: false })
  const { state } = service.store
  const server = createServer(service.app)
  const root = await listen(server)
  const stop = mountVoice(server, service)
  t.after(() => {
    stop()
    for (const ws of provider.clients) ws.terminate()
    provider.close()
    for (const s of [model, server]) {
      s.closeAllConnections()
      s.close()
    }
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  async function connect(id: string, secret: string, mode: SimDevice['engine']) {
    const socket = new WebSocket('ws://' + root + '/api/sim/' + id + '/stream', {
      headers: { Authorization: 'Bearer ' + secret },
    })
    const messages = on(socket, 'message', { close: ['close'] })
    const read = async () => {
      const next = await messages.next()
      assert.ok(!next.done)
      return JSON.parse(String(next.value[0]))
    }
    assert.equal((await read()).type, 'ready')
    socket.send(JSON.stringify({ type: 'ring' }))
    const { callId } = await read()
    assert.equal((await read()).type, 'answer')
    socket.send(JSON.stringify({ type: 'connected', callId }))
    assert.equal((await read()).type, 'stream')
    const session = state.sessions[0]
    function upload(text: string) {
      utterance = text
      submitted = new Promise<void>((resolve) => {
        onSubmit = resolve
      })
      if (mode === 'cascade') onSubmit()
      for (let i = 0; i < 30; i++) socket.send(Buffer.alloc(640, i < 4 ? 17 : 0))
      return submitted
    }
    async function turn(text: string, mime: string) {
      upload(text)
      const start = await read()
      assert.equal(start.type, 'play')
      assert.equal(start.mime, mime)
      const binary = await messages.next()
      assert.ok(!binary.done)
      assert.equal(binary.value[1], true)
      const bytes = binary.value[0] as Buffer
      if (mime === 'audio/wav') {
        assert.equal(bytes.readUInt32LE(24), 24000)
        assert.deepEqual(bytes.subarray(44), Buffer.alloc(4))
      } else assert.deepEqual(bytes, Buffer.alloc(5))
      const end = await read()
      assert.deepEqual(end, { type: 'playEnd', bytes: bytes.length, clipId: start.clipId, callId })
      socket.send(JSON.stringify({ type: 'played', clipId: end.clipId, callId }))
      const input = session.messages.findLast((m) => m.role === 'user')!
      assert.equal(input.text, text)
      const decision = input.caseInfo?.voiceRouting
      assert.ok(decision)
      const records = state.events.filter(
        (e) => e.sessionId === session.id && e.type === 'voice.arbitrated' && e.data.turnId === input.id,
      )
      assert.equal(records.length, 1)
      const { engine, provider, reason, mode: recordedMode, ...routing } = decision
      assert.equal(recordedMode, mode)
      assert.equal(engine, mime === 'audio/wav' ? 'realtime' : 'cascade')
      const data = records[0].data
      assert.deepEqual([data.engine, data.provider, data.mode, data.reason], [engine, provider, mode, reason])
      assert.deepEqual(data.routing, routing)
      assert.ok(Number.isFinite(routing.durationMs) && routing.durationMs >= 0)
      assert.ok(Number.isSafeInteger(routing.historyMessages) && routing.historyMessages >= 0)
      const winners = routing.candidates.filter((candidate) => candidate.status === 'selected')
      assert.equal(winners.length, 1)
      assert.equal(winners[0].engine, engine)
      assert.equal(winners[0].provider, provider)
      for (const candidate of routing.candidates) {
        assert.ok(candidate.provider)
        if (candidate.durationMs !== undefined)
          assert.ok(Number.isFinite(candidate.durationMs) && candidate.durationMs >= 0)
      }
      return decision
    }
    return { turn, upload, session, socket }
  }
  const a = await connect('a', token, 'realtime')
  assert.equal((await a.turn('你好', 'audio/wav')).historyMessages, 0)
  state.interruption.mode = 'immediate'
  await a.upload('waiting')
  assert.equal((await a.turn('在吗', 'audio/wav')).historyMessages, 2)
  state.interruption.mode = 'semantic'
  assert.equal(
    state.events.some((e) => e.type === 'voice.failed'),
    false,
  )
  assert.deepEqual(
    a.session.messages.map((m) => [m.role, m.text, !!m.caseInfo?.interrupted]),
    [
      ['user', '你好', false],
      ['assistant', '你好，请问有什么需要？', false],
      ['user', '', true],
      ['user', '在吗', false],
      ['assistant', '你好，请问有什么需要？', false],
    ],
  )
  assert.deepEqual(previous, ['你好', '你好，请问有什么需要？', '你好', '你好，请问有什么需要？'])
  assert.equal(transcriptions, 0)
  assert.equal(syntheses, 0)
  a.socket.terminate()
  for (const kind of ['asr', 'tts'] as const)
    state.models.push({
      id: kind,
      name: kind,
      kind,
      model: kind,
      active: true,
      baseUrl: 'http://' + endpoint + '/v1',
      hasKey: false,
      stream: false,
      timeoutMs: 4000,
      provider: 'openai',
      maxTokens: 100,
    })
  const b = await connect('b', skillToken, 'parallel')
  const greeting = await b.turn('您好', 'audio/wav')
  assert.equal(greeting.provider, 'dashscope')
  assert.equal(greeting.primary, 'cascade')
  assert.equal(greeting.output, 'native')
  assert.equal(greeting.trigger, 'greeting')
  assert.equal(greeting.input, 'asr')
  assert.deepEqual(
    greeting.candidates.map((c) => [c.status, c.requested]),
    [
      ['transcribed', true],
      ['selected', true],
    ],
  )
  assert.equal(state.tasks.length, 0)
  const timeout = await b.turn('喂', 'audio/mpeg')
  assert.equal(timeout.historyMessages, 0) // DashScope receives only the current utterance.
  assert.ok(timeout.candidates.some((c) => c.engine === 'realtime' && c.status === 'timeout'))
  assert.ok(
    state.events.some(
      (e) => e.type === 'voice.failed' && e.data.stage === 'realtime' && e.data.reason === 'timeout',
    ),
  )
  await b.turn('你好', 'audio/mpeg') // Not in the selected subset.
  const business = await b.turn('查询订单 SC20260519', 'audio/mpeg')
  await canceled
  assert.ok(business.candidates.some((c) => c.engine === 'realtime' && c.status === 'cancelled'))
  assert.equal(answers, 4)
  assert.equal(transcriptions, 4)
  assert.equal(syntheses, 3)
  assert.equal(b.session.messages.length, 8)
  assert.equal(state.tasks.filter((t) => t.capabilityId === 'order.query').length, 1)
  const decisions = state.events.filter((e) => e.type === 'voice.arbitrated').map((e) => e.data.reason)
  assert.deepEqual(decisions, ['configured', 'configured', 'greeting', 'timeout', 'policy', 'policy'])
  b.socket.terminate()
  const c = await connect('c', fallbackToken, 'parallel')
  const failed = await c.turn('早上好', 'audio/mpeg')
  assert.ok(failed.candidates.some((c) => c.engine === 'realtime' && c.status === 'failed'))
  const disagreement = await c.turn('hello', 'audio/mpeg')
  assert.ok(disagreement.candidates.some((c) => c.engine === 'realtime' && c.status === 'discarded'))
  // Neither the turn nor its evidence should contain the losing provider's payload.
  const saved = JSON.stringify([c.session, state.events.filter((e) => e.sessionId === c.session.id)])
  for (const marker of [
    discardedTranscript,
    discardedText,
    discardedAudio.toString('base64'),
    discardedAudio.join(','),
    key,
  ])
    assert.ok(!saved.includes(marker))
  const fallback = state.events.filter((e) => e.sessionId === c.session.id && e.type === 'voice.arbitrated')
  assert.deepEqual(
    fallback.map((e) => e.data.reason),
    ['unavailable', 'disagreement'],
  )
  assert.ok(fallback.every((e) => e.data.engine === 'cascade'))
  assert.equal(c.session.messages.length, 4)
  assert.equal(state.tasks.filter((t) => t.sessionId === c.session.id).length, 0)
  c.socket.terminate()
  const d = await connect('d', cascadeToken, 'cascade')
  const before = answers
  const cascade = await d.turn('你好', 'audio/mpeg')
  assert.equal(cascade.reason, 'configured')
  assert.ok(cascade.candidates.some((c) => c.engine === 'realtime' && c.status === 'skipped'))
  assert.equal(answers, before)
  d.socket.terminate()
})

test('SIM · 关闭增量模式后，直通 PCM24 仍需协商双头，收齐转写及回复才交付', { timeout: 15000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-sim-direct-'))
  const token = randomUUID()
  const model = createServer()
  const host = await listen(model)
  const provider = new WebSocketServer({ server: model })
  let complete: () => void
  const parts = [Buffer.alloc(2100, 1), Buffer.alloc(4096, 2), Buffer.alloc(16, 3)]
  provider.on('connection', (ws) =>
    ws.on('message', (data) => {
      const { type } = JSON.parse(String(data))
      if (type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }))
      if (type === 'response.create') {
        for (const part of parts)
          ws.send(JSON.stringify({ type: 'response.audio.delta', delta: part.toString('base64') }))
        ws.send(JSON.stringify({ type: 'response.audio_transcript.done', transcript: '你好' }))
        ws.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
        complete()
      }
    }),
  )
  for (const [key, value] of Object.entries({
    SERVICECAT_SIM_DEVICES: JSON.stringify([
      {
        tenant: 'default',
        id: 'direct',
        agentId: 'mia',
        engine: 'realtime',
        provider: 'dashscope',
        autoAnswer: true,
        token,
      },
    ]),
    SERVICECAT_REALTIME_INCREMENTAL: '0',
    SERVICECAT_DASHSCOPE_REALTIME_KEY: randomUUID(),
    SERVICECAT_DASHSCOPE_REALTIME_URL: 'ws://' + host + '/?model=qwen3.5-omni',
  })) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
  }
  const service = await createApp({ dataDir, detect: false, demos: false })
  const server = createServer(service.app)
  const root = await listen(server)
  const stop = mountVoice(server, service)
  t.after(() => {
    stop()
    for (const ws of provider.clients) ws.terminate()
    provider.close()
    for (const s of [model, server]) {
      s.closeAllConnections()
      s.close()
    }
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  for (const [flow, raw] of [
    [false, true],
    [true, false],
    [true, true],
  ]) {
    const ready = new Promise<void>((r) => {
      complete = r
    })
    const socket = new WebSocket('ws://' + root + '/api/sim/direct/stream', {
      headers: {
        authorization: 'Bearer ' + token,
        ...(flow && { 'X-ServiceCat-Media': 'flow-v1' }),
        ...(raw && { 'X-ServiceCat-Audio': 'pcm24-v1' }),
      },
    })
    const messages = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(5000) })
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
    const report = (type: string, data = {}) => socket.send(JSON.stringify({ type, callId, ...data }))
    report('connected')
    assert.equal((await next()).type, 'stream')
    for (let i = 0; i < 28; i++) socket.send(Buffer.alloc(640, i < 4 ? 17 : 0))
    await ready
    if (flow) {
      for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640))
      for (let i = 1; i <= 8; i++) assert.equal((await next()).frames, i * 4)
    }
    assert.equal(service.store.state.sessions[0].messages.length, 0)
    const direct = flow && raw
    if (direct) {
      // B starts while A still awaits its transcript. A cannot release B's hold.
      for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640, 17))
      assert.equal((await next()).frames, 36)
    }
    const current = [...provider.clients].find((ws) => ws.readyState === WebSocket.OPEN)!
    const finished = direct && once(current, 'close')
    current.send(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: '您好',
      }),
    )
    if (direct) {
      await finished
      assert.equal(service.store.state.sessions[0].messages.length, 2)
      for (let i = 0; i < 4; i++) socket.send(Buffer.alloc(640))
      assert.equal((await next()).frames, 40) // No play control or bytes yet.
      report('gap', { dropped: 1 }) // Abandon B. A is now clear to play.
    }
    const play = await next()
    assert.equal(play.type, 'play')
    assert.equal(play.mime, direct ? 'audio/pcm;rate=24000' : 'audio/wav')
    const chunks: Buffer[] = []
    let length = 0
    for (;;) {
      const packet = await next()
      if (!Buffer.isBuffer(packet)) {
        assert.equal(packet.type, 'playEnd')
        assert.equal(packet.bytes, length)
        break
      }
      chunks.push(packet)
      length += packet.length
      if (flow) report('consumed', { clipId: play.clipId, bytes: length })
    }
    assert.deepEqual(Buffer.concat(chunks).subarray(direct ? 0 : 44), Buffer.concat(parts))
    report('played', { clipId: play.clipId })
    report('ended')
    socket.send(JSON.stringify({ type: 'ring' }))
    assert.equal((await next()).type, 'ringing')
    assert.equal((await next()).type, 'answer')
    const closed = once(socket, 'close')
    socket.close()
    await closed
  }
})
