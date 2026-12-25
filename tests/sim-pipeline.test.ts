import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'

const query = '查订单 SC20260519'
const answer = '订单已发货。'
const nativeAudio = Buffer.alloc(384, 13)
const workspaceAudio = Buffer.alloc(100, 42)
const asr = '/v1/audio/transcriptions'
const tts = '/v1/audio/speech'
const timeout = 10000

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return '127.0.0.1:' + address.port
}

function receive(socket: WebSocket) {
  const messages = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(timeout - 1000) })
  return async (type?: string) => {
    const item = await messages.next()
    assert.ok(!item.done, '连接提前关闭')
    const [raw, binary] = item.value
    if (binary) {
      assert.equal(type, undefined, '终端收到意外音频')
      return raw
    }
    const packet = JSON.parse(String(raw))
    if (type) assert.equal(packet.type, type)
    return packet
  }
}

// Only the upstream sockets are fixtures. Run the SIM protocol, VAD, streaming
// uplink, authorization, workspace task scheduler, storage and playback together.
async function setup(t: TestContext, routing: 'guided' | 'intent' | 'cascade', buffered = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sim-pipeline-'))
  const token = randomUUID()
  const requests: string[] = []
  const spoken: string[] = []
  const transcripts: string[] = []
  const model = createServer(async (req, res) => {
    requests.push(req.url!)
    if (req.url === asr && transcripts.length) {
      req.resume()
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ text: transcripts.shift() }))
    }
    if (req.url !== tts) return res.writeHead(404).end()
    let body = ''
    for await (const part of req) body += part
    spoken.push(JSON.parse(body).input)
    res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(workspaceAudio)
  })
  const host = await listen(model)
  const upstream = new WebSocketServer({ server: model })
  const provider = buffered ? 'dashscope' : 'openai'
  const prefix = buffered ? 'SERVICECAT_DASHSCOPE_REALTIME_' : 'SERVICECAT_REALTIME_'
  const device = {
    id: 'bridge',
    tenant: 'default',
    agentId: 'mia',
    token,
    autoAnswer: true,
    engine: routing === 'cascade' ? 'cascade' : 'realtime',
    provider,
    realtimeRouting: routing === 'cascade' ? undefined : routing,
  }
  for (const [key, value] of Object.entries({
    SERVICECAT_SIM_DEVICES: JSON.stringify([device]),
    SERVICECAT_REALTIME_INCREMENTAL: buffered ? '0' : '1',
    SERVICECAT_SIM_PREVIEW_MS: routing === 'cascade' ? '600' : '0',
    [prefix + 'URL']: 'ws://' + host + '/?model=' + (buffered ? 'qwen3-omni-realtime' : 'gpt-realtime'),
    [prefix + 'KEY']: randomUUID(),
  })) {
    const prior = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (prior === undefined) delete process.env[key]
      else process.env[key] = prior
    })
  }
  const service = await createApp({ dataDir, detect: false, demos: false })
  const state = service.store.state
  state.interruption.mode = 'immediate'
  // A redirect must not depend on a second ASR model.
  for (const kind of ['asr', 'tts'] as const) {
    if (routing !== 'cascade' && kind === 'asr') continue
    state.models.push({
      id: kind,
      kind,
      name: kind,
      model: kind,
      active: true,
      baseUrl: 'http://' + host + '/v1',
      hasKey: false,
      stream: false,
      timeoutMs: 4000,
      provider: 'openai',
      maxTokens: 100,
    })
  }
  const server = createServer(service.app)
  const address = await listen(server)
  const stop = mountVoice(server, service)
  const deviceSocket = new WebSocket('ws://' + address + '/api/sim/bridge/stream', {
    headers: {
      Authorization: 'Bearer ' + token,
      'X-ServiceCat-Media': 'flow-v1',
      'X-ServiceCat-Audio': 'pcm24-v1',
    },
  })
  t.after(() => {
    deviceSocket.terminate()
    stop()
    for (const peer of upstream.clients) peer.terminate()
    upstream.close()
    for (const item of [model, server]) {
      item.closeAllConnections()
      item.close()
    }
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { deviceSocket, upstream, state, store: service.store, transcripts, requests, spoken }
}

async function answerCall(deviceSocket: WebSocket) {
  const control = receive(deviceSocket)
  let callId: string | undefined
  const report = (type: string, data: object = {}) =>
    deviceSocket.send(JSON.stringify({ type, callId, ...data }))
  await control('ready')
  report('capabilities', { pause: true })
  report('ring')
  callId = (await control('ringing')).callId
  assert.equal((await control('answer')).callId, callId)
  report('connected')
  assert.equal((await control('stream')).callId, callId)
  let count = 0
  async function frames(loud = false) {
    for (let i = 0; i < 4; i++) deviceSocket.send(Buffer.alloc(640, loud ? 17 : 0))
    count += 4
    assert.equal((await control('captured')).frames, count)
  }
  async function play(native = false) {
    const { clipId, mime } = await control('play')
    const payload = native ? nativeAudio : workspaceAudio
    assert.equal(mime, native ? 'audio/pcm;rate=24000' : 'audio/mpeg')
    assert.deepEqual(await control(), payload)
    report('consumed', { clipId, bytes: payload.length })
    assert.equal((await control('playEnd')).clipId, clipId)
    report('played', { clipId })
  }
  return { play, report, frames }
}

async function call(t: TestContext, routing: 'guided' | 'intent', buffered = false) {
  const { deviceSocket, upstream, state, requests, spoken } = await setup(t, routing, buffered)
  const { play, frames } = await answerCall(deviceSocket)
  const connected = once(upstream, 'connection').then(([socket]) => {
    const peer: WebSocket = socket
    const events: string[] = []
    peer.on('message', (raw) => events.push(JSON.parse(String(raw)).type))
    return { peer, events, read: receive(peer), closed: once(peer, 'close') }
  })
  await frames(true)
  for (let i = 0; i < 6; i++) await frames()
  const { peer, read, events, closed } = await connected
  const push = (type: string, data: object = {}) => peer.send(JSON.stringify({ type, ...data }))
  const initial = await read('session.update')
  push('session.updated', { session: initial.session })
  await read('input_audio_buffer.append')
  let packet
  do packet = await read()
  while (packet.type === 'input_audio_buffer.append')
  assert.equal(packet.type, 'input_audio_buffer.commit')
  const item_id = 'user-audio'
  push('input_audio_buffer.committed', { item_id })
  const final = (transcript: string) =>
    push('conversation.item.input_audio_transcription.completed', { item_id, transcript })
  const session = state.sessions[0]
  const audio = buffered ? 'response.audio' : 'response.output_audio'
  async function draft() {
    if (buffered) final(query)
    else
      for (const delta of ['查订单 SC2026', '0519'])
        push('conversation.item.input_audio_transcription.delta', { item_id, delta })
    const { session: patch } = await read('session.update')
    assert.match(patch.instructions, /订单状态为「已发货」/)
    assert.doesNotMatch(patch.instructions, /SC20260519|杭州|西湖|顺丰|SF143/)
    push('session.updated', { session: patch })
    await read('response.create')
    push(audio + '.delta', { delta: nativeAudio.toString('base64') })
    // A provider round-trip followed by an ordered device ACK proves that
    // completed PCM remained private, without a sleep or a timing threshold.
    const pong = once(peer, 'pong')
    peer.ping()
    await pong
    await frames()
    assert.equal(session.messages.length, 0)
    assert.equal(state.tasks.length, 0)
    assert.deepEqual(requests, [])
  }
  async function playback(native: boolean) {
    await play(native)
    await closed
    assert.deepEqual(requests, native ? [] : [tts])
    assert.deepEqual(spoken, native ? [] : [session.messages[1].text])
    assert.deepEqual(
      session.messages.map((m) => m.role),
      ['user', 'assistant'],
    )
    const input = session.messages[0]
    const routing = input.caseInfo!.voiceRouting!
    assert.equal(routing.primary, 'realtime')
    assert.equal(routing.output, native ? 'native' : 'workspace')
    assert.deepEqual(
      routing.candidates.map((c) => c.requested),
      [false, true],
    )
    assert.equal(routing.candidates[0].status, 'skipped')
    assert.equal(routing.input, 'realtime')
    assert.equal(routing.trigger, native ? 'realtime' : 'transcript')
    assert.equal(routing.playback, native ? 'audio' : 'tts')
    assert.equal(routing.reason, native ? 'guided' : 'intent')
    assert.equal(
      routing.candidates.find((c) => c.engine === 'realtime')?.status,
      native ? 'selected' : 'transcribed',
    )
    assert.equal(state.events.filter((e) => e.type === 'voice.arbitrated').length, 1)
    assert.equal(state.events.filter((e) => e.type === 'response.generated').length, 1)
    assert.doesNotMatch(JSON.stringify(routing), /SC202605|杭州|西湖/)
    return routing
  }
  async function cancel() {
    await read('response.cancel')
    push('response.done', { response: { status: 'cancelled' } })
  }
  function finish() {
    push(audio + '_transcript.done', { transcript: answer })
    push('response.done', { response: { status: 'completed' } })
  }
  return { state, session, events, closed, draft, final, playback, finish, frames, cancel, requests }
}

for (const buffered of [false, true])
  test(
    'SIM · ' + (buffered ? '千问整段输入' : '流式提前拟答') + ' · 只读订单引导只调用一次原生语音',
    { timeout },
    async (t) => {
      const s = await call(t, 'guided', buffered)
      await s.draft()
      if (!buffered) s.final(query)
      s.finish()
      const route = await s.playback(true)
      assert.equal(route.guidance?.status, 'applied')
      assert.deepEqual(route.guidance?.steps, ['intent', 'order'])
      assert.equal(!!route.guidance?.early, !buffered)
      const dispatch = s.session.messages[0].caseInfo?.dispatch
      assert.equal(dispatch?.reused, 1)
      assert.equal(dispatch?.direct, 0)
      assert.equal(dispatch?.partial, buffered ? 0 : 1)
      assert.equal(dispatch?.calls?.[0].phase, buffered ? 'final' : 'partial')
      assert.equal(dispatch?.calls?.[0].outcome, 'reused')
      assert.equal(dispatch?.calls?.[0].capabilityId, 'order.query')
      assert.equal(s.session.messages[1].guided, true)
      assert.deepEqual(
        s.session.messages.map((m) => m.text),
        [query, answer],
      )
      assert.equal(s.state.tasks.length, 0)
      assert.equal(s.events.filter((e) => e === 'response.create').length, 1)
    },
  )

test('SIM · intent 只消耗一次转写，只触发一次本地任务和工作区 TTS', { timeout }, async (t) => {
  const s = await call(t, 'intent')
  s.final(query)
  await s.playback(false)
  assert.equal(s.events.filter((e) => e === 'session.update').length, 1)
  assert.ok(!s.events.includes('response.create'))
  assert.equal(s.state.tasks.length, 1)
  assert.equal(s.state.tasks[0].attempts, 1)
  assert.equal(s.state.tasks[0].status, 'completed')
  assert.match(s.session.messages[1].text, /已发货/)
})

async function cascadePreview(t: TestContext, final: string) {
  const { deviceSocket, state, store, transcripts, requests, spoken } = await setup(t, 'cascade')
  const { frames, play, report } = await answerCall(deviceSocket)
  transcripts.push(query, final)
  const session = state.sessions[0]
  const preview = new Promise<void>((resolve) => {
    function watch() {
      if (!session.intents.at(-1)?.preloads?.calls.length) return
      store.listeners.delete(watch)
      resolve()
    }
    store.listeners.add(watch)
  })
  for (let i = 0; i < 7; i++) await frames(true)
  assert.deepEqual(requests, [])
  for (let i = 0; i < 3; i++) await frames(true)
  await preview
  const draft = session.intents.at(-1)!
  assert.equal(draft.status, 'provisional')
  assert.equal(draft.preloads?.calls[0].replyCandidate, true)
  assert.equal(draft.preloads?.calls[0].outcome, 'prepared')
  assert.equal(state.tasks.length, 0)
  assert.equal(session.messages.length, 0)
  assert.deepEqual(requests, [asr])

  return { session, state, draft, frames, play, report, spoken, requests }
}

for (const revised of [false, true])
  test(
    'SIM · 级联本地预转写 · ' + (revised ? '改口后丢弃原单' : '终稿验证通过后复用'),
    { timeout },
    async (t) => {
      const final = revised ? '查订单 SC20260518' : query + '。'
      const { session, state, frames, play, spoken, requests } = await cascadePreview(t, final)
      for (let i = 0; i < 6; i++) await frames()
      await play()
      assert.deepEqual(requests, [asr, asr, tts])
      assert.equal(session.messages[0].text, final)
      const early = state.events.find((e) => e.type === 'asr.preview.completed')
      const complete = state.events.find((e) => e.type === 'asr.completed')
      assert.ok(early && complete)
      assert.equal(early.traceId, session.messages[0].id)
      assert.equal(early.traceId, complete.traceId)
      assert.ok(Number(early.data.bytes) > 0 && Number(early.data.bytes) < Number(complete.data.bytes))
      assert.doesNotMatch(JSON.stringify(early.data), /SC2026|查订单/)
      const info = session.messages[0].caseInfo!
      assert.equal(info.voiceRouting?.trigger, 'workspace')
      assert.equal(info.voiceRouting?.input, 'asr')
      assert.equal(info.dispatch?.partial, revised ? 0 : 1)
      assert.equal(
        info.dispatch?.calls?.find((c) => c.replyCandidate)?.outcome,
        revised ? 'discarded' : 'reused',
      )
      assert.equal(state.tasks.length, 1)
      assert.equal(state.tasks[0].attempts, 1)
      assert.equal(state.tasks[0].input.orderId, revised ? 'SC20260518' : 'SC20260519')
      assert.deepEqual(spoken, [session.messages[1].text])
      assert.match(spoken[0], revised ? /未发货/ : /已发货/)
    },
  )

test('SIM · 上行断流撤销候选，下一段即使单号相同也重新核验', { timeout }, async (t) => {
  const { session, state, draft, frames, play, report, requests } = await cascadePreview(t, query)
  report('gap', { dropped: 1 })
  for (let i = 0; i < 6; i++) await frames()
  assert.equal(draft.status, 'cancelled')
  assert.equal(draft.preloads?.calls[0].outcome, 'discarded')
  assert.equal(state.tasks.length, 0)
  await frames(true)
  for (let i = 0; i < 6; i++) await frames()
  await play()
  assert.deepEqual(requests, [asr, asr, tts])
  assert.equal(session.messages[0].caseInfo?.dispatch?.partial, 0)
  assert.equal(state.tasks.length, 1)
})

test('SIM · 禁止预测的级联通话不请求额外转写', { timeout }, async (t) => {
  const { deviceSocket, state, transcripts, requests } = await setup(t, 'cascade')
  state.policy.allowPredict = false
  transcripts.push(query)
  const { frames, play } = await answerCall(deviceSocket)
  for (let i = 0; i < 10; i++) await frames(true)
  for (let i = 0; i < 6; i++) await frames()
  await play()
  assert.deepEqual(requests, [asr, tts])
  assert.equal(state.tasks.length, 1)
  assert.equal(state.sessions[0].messages[0].caseInfo?.dispatch?.prepared, 0)
  assert.ok(!state.events.some((e) => e.type.startsWith('asr.preview')))
})

test('SIM · 候选生成后客户改口，只播工作区审批提示，取消候选且不执行撤单', { timeout }, async (t) => {
  const s = await call(t, 'guided')
  await s.draft()
  const correction = '取消订单 SC20260518'
  s.final(correction)
  await s.cancel()
  assert.equal((await s.playback(false)).guidance?.status, 'fallback')
  assert.equal(s.session.messages[0].text, correction)
  assert.doesNotMatch(s.session.messages[1].text, /已发货/)
  assert.equal(s.state.tasks.length, 1)
  assert.equal(s.state.tasks[0].status, 'waiting_approval')
  assert.equal(s.state.tasks[0].attempts, 0)
  assert.equal(s.state.orders?.find((o) => o.id === 'SC20260518')?.status, '未发货')
})

test('SIM · 转写未变但订单状态变更，候选失效，工作区重查后只播放最新结果', { timeout }, async (t) => {
  const s = await call(t, 'guided')
  await s.draft()
  s.state.orders!.find((o) => o.id === 'SC20260519')!.status = '已退款'
  s.final(query)
  await s.cancel()
  assert.equal((await s.playback(false)).guidance?.status, 'fallback')
  assert.equal(s.state.tasks.length, 1)
  assert.equal(s.state.tasks[0].status, 'completed')
  assert.match(s.session.messages[1].text, /已退款/)
  assert.doesNotMatch(s.session.messages[1].text, /已发货/)
  assert.equal(s.session.messages[1].guided, undefined)
})

test('SIM · 终稿前新一轮起音打断，候选不能落库、播报或启动工具', { timeout }, async (t) => {
  const s = await call(t, 'guided')
  await s.draft()
  await s.frames(true)
  await s.cancel()
  await s.closed
  await s.frames(true)
  assert.deepEqual(
    s.session.messages.map((m) => [m.role, m.text, m.caseInfo?.interrupted]),
    [['user', '', true]],
  )
  assert.equal(s.state.tasks.length, 0)
  assert.deepEqual(s.requests, [])
  assert.ok(
    !s.state.events.some((e) => ['voice.arbitrated', 'sim.downlink', 'response.generated'].includes(e.type)),
  )
})
