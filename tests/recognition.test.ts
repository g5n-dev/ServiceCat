import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once, on } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { normalizeRecognition, uncertainRecognition } from '../recognition.ts'
import { DASHSCOPE_ASR_MODEL } from '../models.ts'
import { createApp } from '../server/app.ts'
import { transcribe, transcribeWithEvidence } from '../server/model-transport.ts'
import { mountVoice } from '../server/voice.ts'
import { voiceQueue } from '../server/voiceQueue.ts'
import { arbitrate } from '../server/simArbitration.ts'
import { voicePlan } from '../sim.ts'
import { simDialogue, type CallContext } from '../server/simDialogue.ts'
import { credential } from './httpFixture.ts'

test('仅保留原生置信度和三个不同备选，剔除过长文本，不用词级分数猜测整句', () => {
  for (const confidence of [undefined, null, false, NaN, Infinity, -0.01, 1.01, 97, '0.8']) {
    assert.equal(
      normalizeRecognition('原话', { confidence, avg_logprob: -0.1, words: [{ confidence: 1 }] }),
      undefined,
    )
  }
  assert.equal(normalizeRecognition('原话', { alternatives: [{ text: '原话' }, null, '   '] }), undefined)
  assert.deepEqual(
    normalizeRecognition('订单 1', {
      confidence: 0,
      alternatives: [
        { text: ' 订单 １ ' },
        { text: 'a'.repeat(501) },
        { text: ' 订单2 ', confidence: 1, other: '忽略' },
        { text: '订单2' },
        { text: '订单3', confidence: 70 },
        '订单4',
        '订单5',
      ],
    }),
    {
      confidence: 0,
      incompleteAlternatives: true,
      alternatives: [{ text: '订单2', confidence: 1 }, { text: '订单3' }, { text: '订单4' }],
    },
  )
  assert.equal(uncertainRecognition(), false)
  assert.equal(uncertainRecognition({ confidence: 0.7 }), false)
  assert.equal(uncertainRecognition({ confidence: 0 }), true)
})

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

test('HTTP、WS 预览与终稿、SIM 级联透传原生证据，路由和事件不写入备选文本', { timeout: 12000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-asr-'))
  const priorPassword = process.env.SERVICECAT_ADMIN_PASSWORD
  const priorPort = process.env.SERVICECAT_VOICE_PORT
  const password = credential()
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const service = await createApp({ dataDir: dir, detect: false, demos: false })
  const server = createServer(service.app)
  const origin = 'http://127.0.0.1:' + (await listen(server))
  const stop = mountVoice(server, service)
  const text = '您好'
  const recognition = { confidence: 0.63, alternatives: [{ text: '另一个候选', confidence: 0.29 }] }
  let include = true
  let hold: ((send: () => void) => void) | undefined
  const engine = createServer((req, res) => {
    req.resume()
    const result = include ? { text, ...recognition } : { text }
    res.setHeader('content-type', 'application/json')
    const send = () => res.end(JSON.stringify(req.url?.startsWith('/api/v1/') ? { output: result } : result))
    if (hold) hold(send)
    else send()
  })
  const port = await listen(engine)
  process.env.SERVICECAT_VOICE_PORT = String(port)
  const ws = new WebSocketServer({ server: engine })
  ws.on('connection', (peer) => {
    let preview = true
    peer.on('message', (raw, binary) => {
      if (!binary) return peer.send('configured')
      if (preview) peer.send('preview')
      preview = false
      peer.send(raw)
    })
  })
  t.after(() => {
    stop()
    for (const peer of ws.clients) peer.terminate()
    ws.close()
    for (const s of [server, engine]) {
      s.closeAllConnections()
      s.close()
    }
    service.close()
    if (priorPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
    else process.env.SERVICECAT_ADMIN_PASSWORD = priorPassword
    if (priorPort === undefined) delete process.env.SERVICECAT_VOICE_PORT
    else process.env.SERVICECAT_VOICE_PORT = priorPort
    rmSync(dir, { recursive: true, force: true })
  })
  let cookie = ''
  async function post(path: string, body: object) {
    const result = await fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.ok(result.ok)
    cookie = result.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return result.json()
  }
  await post('auth/login', { name: 'admin', password })
  const baseUrl = 'http://127.0.0.1:' + port
  await post('models', {
    name: '本机识别',
    provider: 'openai',
    model: 'whisper-fixture',
    kind: 'asr',
    active: true,
    baseUrl: baseUrl + '/v1',
  })
  const { id } = await post('sessions', { agentId: 'mia', channel: 'voice' })
  const input = { data: 'YWJj', mime: 'audio/wav', sessionId: id }
  assert.deepEqual(await post('models/transcribe', input), { text, recognition })
  include = false
  assert.deepEqual(await post('models/transcribe', input), { text })
  include = true
  const signal = AbortSignal.timeout(8000)
  const wav = Buffer.alloc(640)
  const model = service.gateway.resolve('asr')
  assert.equal(await transcribe(model, wav, 'audio/wav', signal), text)
  const dash = {
    ...model.config,
    provider: 'dashscope' as const,
    model: DASHSCOPE_ASR_MODEL,
    baseUrl: baseUrl + '/api/v1',
  }
  assert.deepEqual(await transcribeWithEvidence({ config: dash, key: 'fixture' }, wav, 'audio/wav', signal), {
    text,
    recognition,
  })

  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/voice/' + id + '?rate=16000&turns=1', {
    origin,
    headers: { cookie },
  })
  const messages = on(socket, 'message', { close: ['close'], signal })
  const next = async () => {
    const packet = await messages.next()
    assert.ok(!packet.done)
    return JSON.parse(String(packet.value[0]))
  }
  assert.equal((await next()).type, 'ready')
  for (const type of ['partial', 'final']) {
    socket.send(wav)
    const result = await next()
    assert.equal(result.type, type)
    assert.deepEqual(result.recognition, recognition)
  }
  socket.terminate()
  const { store, gateway } = service
  const session = { ...store.getSession(id)!, channel: 'sim' as const }
  const device: CallContext['d'] = {
    id: 'd',
    agentId: 'mia',
    engine: 'cascade',
    provider: 'openai',
    ready: true,
    canDial: false,
    status: 'connected',
    rxBytes: 0,
    txBytes: 0,
  }
  const events: unknown[] = []
  const sent: unknown[][] = []
  const recognize = simDialogue({
    d: device,
    plan: voicePlan(device),
    session,
    store,
    gateway,
    pcm24: false,
    schedule: voiceQueue(),
    runtime: {
      send: async (...args: unknown[]) => {
        sent.push(args)
      },
    } as unknown as CallContext['runtime'],
    event: (name, data) => events.push({ name, data }),
    remember() {},
    resume() {},
    discardReplies() {},
    failure: () => assert.fail(),
    playLive: () => assert.fail(),
    flush: () => assert.fail(),
  })
  await recognize(wav, 'test', performance.now(), signal)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0][6], recognition)
  // Stop a live ASR after the request crossed the wire. It may complete
  // the journal entry, never a second runtime.send or another tool plan.
  const waiting = new Promise<() => void>((resolve) => {
    hold = resolve
  })
  const controller = new AbortController()
  const record = recognize.receipt()
  const prior = recognize(wav, 'old', performance.now(), controller.signal, undefined, record)
  const send = await waiting
  hold = undefined
  controller.abort()
  recognize.interrupted('old', record, false)
  assert.equal(session.messages.at(-1)?.text, '')
  send()
  await assert.rejects(prior, { name: 'AbortError' })
  assert.equal(await record.result, text)
  assert.equal(session.messages.at(-1)?.text, text)
  assert.equal(session.messages.at(-1)?.caseInfo?.interrupted, true)
  assert.equal(sent.length, 1)
  assert.equal(events.filter((e) => (e as { name: string }).name === 'asr.completed').length, 2)
  assert.ok(!JSON.stringify([events, store.state.events]).includes('另一个候选'))
  for (const evidence of [
    { confidence: 0.69 },
    { confidence: 1, alternatives: recognition.alternatives },
    { confidence: 0.7 },
  ]) {
    const decision = await arbitrate({
      device: { ...device, engine: 'parallel' },
      session,
      state: store.state,
      signal,
      recognize: async () => ({ text, recognition: evidence }),
      realtime: async () => ({ audio: Buffer.alloc(2), mime: 'audio/wav', transcript: text, text: '回复' }),
    })
    assert.equal(decision.output, uncertainRecognition(evidence) ? 'workspace' : 'native')
    if (decision.output === 'workspace') assert.deepEqual(decision.recognition, evidence)
    assert.ok(!JSON.stringify(decision.routing).includes('另一个候选'))
  }
})
