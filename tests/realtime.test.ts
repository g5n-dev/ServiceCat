import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { defaultInterruption, type Interruption } from '../speech.ts'
import type { State } from '../shared.ts'
import { credential } from './httpFixture.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}
async function stop(server: Server) {
  const done = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await done
}

function client(root: string) {
  let cookie = ''
  return {
    get cookie() {
      return cookie
    },
    async call(path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') {
      const response = await fetch(root + path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      })
      assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status)
      const login = response.headers.get('set-cookie')
      if (login) cookie = login.split(';')[0]
      return response.json()
    },
  }
}

// The Rust endpoint detector is real. Generate 20 ms mono PCM16 frames in
// memory and substitute only the transcript provider. No microphone, model
// weights, external requests or existing ServiceCat workspace are required.
function frames(socket: WebSocket, count: number, amplitude: number) {
  const data = Buffer.alloc(640)
  for (let i = 0; i < 320; i++)
    data.writeInt16LE(Math.round(amplitude * Math.sin((i * 2 * Math.PI * 400) / 16000)), 2 * i)
  for (let n = 0; n < count; n++) socket.send(data)
}

test(
  'tenant voice keeps the customer socket through Rust gate and semantic updates, then closes it on tenant disable',
  {
    skip: process.env.SERVICECAT_TEST_VOICE !== '1',
    timeout: 20000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-realtime-'))
    const previous = process.env.SERVICECAT_ADMIN_PASSWORD
    const password = credential()
    process.env.SERVICECAT_ADMIN_PASSWORD = password
    const service = await createApp({ dataDir: dir, detect: false, demos: false })
    if (previous === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
    else process.env.SERVICECAT_ADMIN_PASSWORD = previous
    const server = createServer(service.app)
    const stopVoice = mountVoice(server, service)
    const origin = await listen(server)
    const audio: Buffer[] = []
    const transcript = ['看', '看到了。', '看到了。', '查物流 SC20260519']
    const mock = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/audio/transcriptions') {
        res.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = Buffer.concat(chunks)
      const start = payload.indexOf('RIFF')
      if (start < 0 || !payload.includes('whisper-fixture') || !payload.includes('audio/wav')) {
        res.writeHead(400).end()
        return
      }
      const wav = payload.subarray(start, start + payload.readUInt32LE(start + 4) + 8)
      audio.push(wav)
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ text: transcript.shift() }))
    })
    const asr = await listen(mock)
    let socket: WebSocket | undefined
    t.after(async () => {
      socket?.terminate()
      stopVoice()
      await Promise.all([stop(mock), stop(server)])
      service.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const platform = client(origin + '/api')
    const slug = 'voice-suite'
    const tenantRoot = origin + '/t/' + slug + '/api'
    const manager = client(tenantRoot)
    const customer = client(tenantRoot + '/client')
    const initial = credential()
    await platform.call('/auth/login', { name: 'admin', password })
    await platform.call('/tenants', { slug, name: '语音联调', password: initial })
    await manager.call('/auth/login', { name: 'admin', password: initial })
    await manager.call('/models', {
      kind: 'asr',
      model: 'whisper-fixture',
      name: '本地转写',
      baseUrl: asr + '/v1',
      provider: 'openai',
      active: true,
    })
    const first: Interruption = {
      ...defaultInterruption,
      adaptive: false,
      threshold: 0.12,
      attackMs: 80,
      endMs: 200,
      mode: 'immediate',
    }
    await manager.call('/interruption', first)
    await customer.call('/auth/guest', {})
    const session = await customer.call('/sessions', { channel: 'voice' })
    assert.equal(session.channel, 'voice')
    const endpoint = tenantRoot.replace(/^http/, 'ws') + '/client/voice/' + session.id + '?rate=16000'
    socket = new WebSocket(endpoint, { origin, headers: { cookie: customer.cookie }, handshakeTimeout: 3000 })
    const stream = on(socket, 'message', { signal: AbortSignal.timeout(14000), close: ['close'] })
    async function packet(expected: string) {
      const { value, done } = await stream.next()
      assert.ok(!done, 'socket unexpectedly closed before ' + expected)
      const event = JSON.parse(String(value[0]))
      assert.equal(
        event.type,
        expected,
        'received ' + JSON.stringify(event) + ' while waiting for ' + expected,
      )
      return event
    }
    async function configured(count: number) {
      const until = performance.now() + 4000
      do {
        const state: State = await manager.call('/state')
        const applied = state.events.filter(
          (e) => e.sessionId === session.id && e.type === 'audio.configured',
        )
        if (applied.length === count) return state
        await delay(20)
      } while (performance.now() < until)
      throw new Error('Rust did not acknowledge configuration ' + count)
    }
    assert.equal((await packet('ready')).mode, 'immediate')
    // RMS about 0.043, below the first threshold.
    frames(socket, 20, 2000)
    frames(socket, 12, 0)
    // The independent HTTP connection can overtake buffered WebSocket frames.
    // A pong orders all preceding client frames before the configuration write.
    // Rust's configuration acknowledgment then fences its own processing.
    const forwarded = once(socket, 'pong', { signal: AbortSignal.timeout(4000) })
    socket.ping('quiet')
    const [marker] = await forwarded
    assert.equal(String(marker), 'quiet')
    const semantic: Interruption = { ...first, mode: 'semantic', threshold: 0.02, backchannels: ['看到了'] }
    await manager.call('/interruption', semantic)
    const quiet = await configured(2)
    assert.ok(!quiet.events.some((e) => e.type === 'audio.speech.started'))
    assert.equal(audio.length, 0)
    frames(socket, 62, 2000)
    assert.equal((await packet('start')).mode, 'semantic')
    const partial = await packet('partial')
    assert.equal(partial.kind, 'pending')
    assert.equal(partial.text, '看')
    frames(socket, 10, 0)
    assert.deepEqual(await packet('final'), {
      type: 'final',
      mode: 'semantic',
      kind: 'backchannel',
      text: '看到了。',
    })
    // The same words are now an explicit stop. Keep the same authenticated
    // WebSocket and require the server to classify against the live dictionary.
    await manager.call('/interruption', {
      ...semantic,
      mode: 'immediate',
      backchannels: [],
      stops: ['看到了'],
    })
    await configured(3)
    frames(socket, 14, 2000)
    frames(socket, 10, 0)
    assert.equal((await packet('start')).mode, 'immediate')
    assert.deepEqual(await packet('final'), {
      type: 'final',
      mode: 'immediate',
      kind: 'stop',
      text: '看到了。',
    })
    await manager.call('/policy', { ...quiet.policy, allowInterrupt: false })
    frames(socket, 16, 2000)
    frames(socket, 10, 0)
    assert.equal((await packet('start')).mode, 'off')
    const final = await packet('final')
    assert.deepEqual(final, { type: 'final', mode: 'off', kind: 'normal', text: '查物流 SC20260519' })
    await customer.call('/sessions/' + session.id + '/messages', { text: final.text })
    const delivered = await customer.call('/state')
    assert.equal(delivered.sessions[0].messages.at(-1).card.blocks[0].title, '顺丰速运')
    assert.doesNotMatch(JSON.stringify(delivered), /whisper-fixture|backchannels|threshold|attackMs/)
    assert.equal(audio.length, 4)
    for (const wav of audio) {
      assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
      assert.equal(wav.readUInt16LE(22), 1)
      assert.equal(wav.readUInt32LE(24), 16000)
      assert.equal(wav.readUInt16LE(34), 16)
      assert.ok(wav.length > 6400)
    }
    const state: State = await manager.call('/state')
    assert.ok(state.events.every((e) => e.tenantId === slug))
    assert.equal(state.events.filter((e) => e.type === 'asr.preview').length, 1)
    assert.equal(state.events.filter((e) => e.type === 'asr.completed').length, 3)
    assert.equal((await platform.call('/state')).sessions.length, 0)
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(2500) })
    await platform.call('/tenants/' + slug, { enabled: false }, 'PATCH')
    await closed
    assert.equal(socket.readyState, WebSocket.CLOSED)
    assert.equal(service.resolveTenant(slug), undefined)
  },
)

const live = { skip: process.env.SERVICECAT_TEST_VOICE !== '1', timeout: 15000 }
async function voiceCases(
  t: import('node:test').TestContext,
  decode: (peak: number, response: import('node:http').ServerResponse) => void,
  model = 'whisper-fixture',
) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-voice-queue-'))
  const password = credential()
  const previous = process.env.SERVICECAT_ADMIN_PASSWORD
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const service = await createApp({ dataDir: dir, detect: false, demos: false })
  if (previous === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
  else process.env.SERVICECAT_ADMIN_PASSWORD = previous
  const server = createServer(service.app)
  const stopVoice = mountVoice(server, service)
  const origin = await listen(server)
  const sockets: WebSocket[] = []
  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const payload = Buffer.concat(chunks)
    const start = payload.indexOf('RIFF')
    if (start < 0) return res.writeHead(400).end()
    const end = start + payload.readUInt32LE(start + 4) + 8
    let peak = 0
    for (let i = start + 44; i < end; i += 2) peak = Math.max(peak, payload.readInt16LE(i))
    res.setHeader('content-type', 'application/json')
    decode(peak, res)
  })
  const asr = await listen(mock)
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    stopVoice()
    await Promise.all([stop(mock), stop(server)])
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const admin = client(origin + '/api')
  await admin.call('/auth/login', { name: 'admin', password })
  await admin.call('/models', {
    kind: 'asr',
    model,
    name: '受控转写',
    baseUrl: asr + '/v1',
    provider: 'openai',
    active: true,
  })
  await admin.call('/interruption', { ...defaultInterruption, adaptive: false, attackMs: 40, endMs: 200 })
  async function connect(named?: string) {
    const user = client(origin + '/api/client')
    let account
    if (named) {
      const details = { name: named, password: credential() }
      account = await admin.call('/auth/users', { ...details, role: 'customer' })
      await user.call('/auth/login', details)
    } else await user.call('/auth/guest', {})
    const session = await user.call('/sessions', { channel: 'voice' })
    return { ...(await open(session.id, user)), account }
  }
  async function open(id: string, guest?: ReturnType<typeof client>) {
    const user = guest ?? admin
    const endpoint = guest
      ? '/api/client/voice/' + id + '?rate=16000'
      : '/api/voice/' + id + '?rate=16000&turns=1'
    const socket = new WebSocket(origin.replace('http:', 'ws:') + endpoint, {
      origin,
      headers: { cookie: user.cookie },
    })
    sockets.push(socket)
    const stream = on(socket, 'message', { signal: AbortSignal.timeout(7000), close: ['close'] })
    async function next(allowError = false) {
      const event = await stream.next()
      assert.ok(!event.done, 'socket closed before all utterances were delivered')
      const packet = JSON.parse(String(event.value[0]))
      if (!allowError) assert.notEqual(packet.type, 'error', packet.text)
      return packet
    }
    const ready = await next()
    assert.equal(ready.type, 'ready')
    function say(amp: number) {
      frames(socket, 16, amp)
      frames(socket, 10, 0)
    }
    return { socket, next, say, id, ready }
  }
  return { connect, open, admin, dir, listeners: () => service.store.speechListeners.size }
}

test('外呼确认后同一语音连接切换 Rust 噪声门限和语义词表，按阶段保留生效回执', live, async (t) => {
  const peaks: number[] = []
  const { admin, open, listeners } = await voiceCases(t, (peak, res) => {
    peaks.push(peak)
    res.end(JSON.stringify({ text: '可以' }))
  })
  const opening = {
    ...defaultInterruption,
    threshold: 0.003,
    attackMs: 40,
    endMs: 200,
    noiseMultiplier: 8,
    noiseCeiling: 0.07,
    mode: 'immediate' as const,
  }
  const outbound = {
    ...opening,
    threshold: 0.006,
    noiseCeiling: 0.01,
    mode: 'semantic' as const,
    backchannels: ['可以'],
  }
  await admin.call('/interruption', { ...defaultInterruption, phone: { opening, outbound } })
  const { id } = await admin.call('/sessions', {
    agentId: 'mia',
    channel: 'phone',
    phone: { direction: 'outbound', purpose: '订单回访', contactId: 'DEMO-001' },
  })
  const path = '/sessions/' + id
  await admin.call(path + '/call', { action: 'answer' })
  const { socket, ready, next, say } = await open(id)
  assert.equal(ready.mode, 'immediate')
  // RMS 0.013 would start a segment under the legacy multiplier, but the
  // opening gate starts at 0.024. Only the louder utterance may reach ASR.
  say(600)
  say(6000)
  const first = await next()
  assert.equal(first.type, 'start')
  assert.equal(first.mode, 'immediate')
  const { speechId, ...consent } = await next()
  assert.ok(speechId)
  assert.deepEqual(consent, {
    type: 'final',
    mode: 'immediate',
    kind: 'normal',
    text: '可以',
  })
  assert.deepEqual(peaks, [6000])
  await admin.call(path + '/messages', { text: consent.text, clientMessageId: speechId })
  // Use the Rust acknowledgement as the barrier, not a fixed delay or
  // another settings write. Only the persisted call phase has changed.
  const until = performance.now() + 3000
  for (;;) {
    const state: State = await admin.call('/state')
    const applied = state.events.filter((e) => e.sessionId === id && e.type === 'audio.configured')
    if (applied.length >= 2) {
      assert.equal(applied.length, 2)
      assert.equal(state.sessions.find((s) => s.id === id)?.phone?.phase, 'connected')
      for (const [stage, profile] of Object.entries({ opening, outbound })) {
        const data = applied.find((e) => e.data.phoneStage === stage)?.data
        assert.ok(data)
        assert.equal(data.engine, 'rust')
        assert.equal(data.mode, profile.mode)
        assert.equal(data.threshold, profile.threshold)
        assert.equal(data.noiseMultiplier, profile.noiseMultiplier)
        assert.equal(data.noiseCeiling, profile.noiseCeiling)
      }
      break
    }
    assert.ok(performance.now() < until, '未收到呼出通话阶段的 Rust 配置回执')
    await delay(20)
  }
  // The same weaker signal now clears the 0.01 ceiling on this connection.
  say(600)
  const second = await next()
  assert.equal(second.type, 'start')
  assert.equal(second.mode, 'semantic')
  const { speechId: followup, ...ack } = await next()
  assert.ok(followup && followup !== speechId)
  assert.deepEqual(ack, {
    type: 'final',
    mode: 'semantic',
    kind: 'backchannel',
    text: '可以',
  })
  assert.deepEqual(peaks, [6000, 600])
  const state: State = await admin.call('/state')
  for (const type of ['audio.speech.started', 'asr.completed']) {
    const ids = state.events.filter((e) => e.sessionId === id && e.type === type).map((e) => e.data.speechId)
    assert.deepEqual(ids, [speechId, followup])
  }
  assert.equal(listeners(), 1)
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(2000) })
  await admin.call(path + '/end', {})
  await closed
  assert.equal(listeners(), 0)
})

test(
  'a slow speculative transcript is abandoned at the endpoint and never delays or replaces the final',
  live,
  async (t) => {
    let began!: () => void, aborted!: () => void
    const preview = new Promise<void>((r) => (began = r))
    const cancelled = new Promise<void>((r) => (aborted = r))
    let calls = 0
    const { connect, admin } = await voiceCases(t, (_peak, res) => {
      if (++calls === 1) {
        res.on('close', aborted)
        began()
        return
      }
      res.end(JSON.stringify({ text: '已修正' }))
    })
    const { socket, next } = await connect()
    frames(socket, 62, 2400)
    assert.equal((await next()).type, 'start')
    await preview
    frames(socket, 10, 0)
    const result = await Promise.race([next(), delay(1500, null, { ref: false })])
    assert.equal(result?.text, '已修正', 'the final was blocked behind an obsolete preview')
    assert.equal(result.type, 'final')
    await cancelled
    const state: State = await admin.call('/state')
    assert.equal(state.events.filter((e) => e.type === 'asr.preview').length, 0)
    assert.equal(state.events.filter((e) => e.type === 'asr.completed').length, 1)
  },
)

test(
  'a burst of eight short turns queues in capture order without closing the microphone',
  live,
  async (t) => {
    let release!: () => void
    const first = new Promise<void>((r) => (release = r))
    let calls = 0
    const { connect } = await voiceCases(t, (peak, res) => {
      const send = () => res.end(JSON.stringify({ text: String(peak) }))
      if (!calls++) void first.then(send)
      else send()
    })
    const { say, next } = await connect()
    const input = Array.from({ length: 8 }, (_, i) => 2100 + i * 100)
    for (const amp of input) say(amp)
    for (let n = 0; n < input.length; n++) assert.equal((await next()).type, 'start')
    release()
    for (const amp of input) {
      const event = await next()
      assert.equal(event.type, 'final')
      assert.equal(event.text, String(amp))
    }
    assert.equal(calls, 8)
  },
)

test(
  'twelve independent microphones share local Whisper capacity and preserve their own transcript',
  live,
  async (t) => {
    let active = 0,
      high = 0,
      rejected = 0
    const { connect } = await voiceCases(t, (peak, res) => {
      if (active >= 4) {
        rejected++
        res.writeHead(429).end()
        return
      }
      high = Math.max(high, ++active)
      setTimeout(() => {
        active--
        res.end(JSON.stringify({ text: String(peak) }))
      }, 60)
    })
    const streams = await Promise.all(Array.from({ length: 12 }, () => connect()))
    await Promise.all(
      streams.map(async ({ say, next }, n) => {
        const level = 2000 + n * 100
        say(level)
        assert.equal((await next()).type, 'start')
        assert.equal((await next()).text, String(level))
      }),
    )
    assert.equal(rejected, 0)
    assert.ok(high >= 2 && high <= 4)
  },
)

test(
  'account revocation cancels active decoding and queued turns before any transcript is delivered',
  live,
  async (t) => {
    let began!: () => void, aborted!: () => void
    const inFlight = new Promise<void>((r) => (began = r))
    const cancelled = new Promise<void>((r) => (aborted = r))
    let count = 0
    const { connect, admin, listeners } = await voiceCases(t, (_peak, res) => {
      count++
      res.on('close', aborted)
      began()
    })
    const { say, socket, next, account } = await connect('测试客户')
    say(2200)
    say(2300)
    await inFlight
    assert.equal((await next()).type, 'start')
    assert.equal((await next()).type, 'start')
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(2000) })
    assert.equal(listeners(), 1)
    await admin.call('/auth/users/' + account.id, { enabled: false }, 'PUT')
    assert.equal(listeners(), 0, 'account revocation must detach the subscription before returning')
    await Promise.all([closed, cancelled])
    assert.equal(count, 1)
    const state: State = await admin.call('/state')
    assert.ok(!state.events.some((e) => e.type === 'asr.completed'))
  },
)

test('an unresponsive recognizer cannot grow the final queue without bound', live, async (t) => {
  let calls = 0
  const { connect, admin, listeners } = await voiceCases(t, () => {
    calls++
  })
  const { say, socket, next } = await connect()
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
  for (let i = 0; i < 25; i++) {
    say(2400)
    assert.equal((await next()).type, 'start')
  }
  const error = await next(true)
  assert.equal(error.type, 'error')
  assert.match(error.text, /积压/)
  await closed
  assert.equal(calls, 1)
  assert.equal(listeners(), 0)
  const state: State = await admin.call('/state')
  const overload = state.events.find((e) => e.type === 'asr.overloaded')
  assert.equal(overload?.data.queued, 24)
  assert.ok(Number(overload.data.queuedBytes) <= 2 * 1024 * 1024)
})

test('语音事件拒写不发送成功回执、不污染下一次提交，重连后可以继续识别', live, async (t) => {
  const { admin, open, dir, listeners } = await voiceCases(t, (peak, res) => {
    if (peak === 2500) res.writeHead(500).end()
    else res.end(JSON.stringify({ text: '重连成功' }))
  })
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  t.after(() => db.close())
  const applied = db.prepare(
    "SELECT COUNT(*) n FROM events WHERE json_extract(body,'$.type')=? AND json_extract(body,'$.sessionId')=?",
  )
  for (const type of [
    'audio.configured',
    'audio.speech.started',
    'asr.preview',
    'asr.completed',
    'asr.failed',
  ]) {
    const { id } = await admin.call('/sessions', { channel: 'voice', agentId: 'mia' })
    const { socket, say, next } = await open(id)
    const count = applied.get(type, id)?.n
    db.exec(
      `CREATE TRIGGER reject_voice BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='${type}' BEGIN SELECT RAISE(IGNORE); END`,
    )
    try {
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) })
      if (type === 'audio.configured') {
        const { interruption } = await admin.call('/state')
        await admin.call('/interruption', { ...interruption, threshold: 0.02 })
      } else {
        if (type === 'asr.preview') frames(socket, 62, 2200)
        else say(type === 'asr.failed' ? 2500 : 2200)
        if (type !== 'audio.speech.started') assert.equal((await next()).type, 'start')
      }
      const error = await next(true)
      assert.equal(error.type, 'error')
      assert.match(error.text, /语音记录保存失败/)
      await closed
      assert.equal(listeners(), 0)
    } finally {
      db.exec('DROP TRIGGER reject_voice')
    }
    await admin.call('/sessions/' + id + '/read', {})
    const state: State = await admin.call('/state')
    assert.equal(applied.get(type, id)?.n, count)
    assert.equal(state.events.filter((e) => e.sessionId === id && e.type === type).length, count)
    assert.ok(!state.events.some((e) => e.sessionId === id && e.type === 'asr.failed'))
  }
  const { id } = await admin.call('/sessions', { channel: 'voice', agentId: 'mia' })
  const retry = await open(id)
  retry.say(2200)
  assert.equal((await retry.next()).type, 'start')
  assert.equal((await retry.next()).text, '重连成功')
  assert.equal(applied.get('asr.completed', id)?.n, 1)
})

test('超过旧 20 秒切片只在真实停顿后交付一次，超限和断线不提交片段', live, async (t) => {
  const peaks: number[] = []
  const { admin, open, listeners } = await voiceCases(
    t,
    (peak, res) => {
      peaks.push(peak)
      res.end(JSON.stringify({ text: peak === 3500 ? '查询订单 SC20260519' : '取消订单 SC20260518' }))
    },
    'fixture-final-only',
  )
  async function input(socket: WebSocket, count: number) {
    for (let i = 0; i < count; i += 50) {
      frames(socket, Math.min(count - i, 50), 2100)
      await delay(4)
    }
  }
  const { id } = await admin.call('/sessions', { channel: 'voice', agentId: 'mia' })
  const first = await open(id)
  await input(first.socket, 1000)
  assert.equal((await first.next()).type, 'start')
  first.say(3500)
  const final = await first.next()
  assert.equal(final.type, 'final')
  assert.ok(final.speechId)
  assert.deepEqual(peaks, [3500])
  await admin.call('/sessions/' + id + '/messages', { text: final.text, clientMessageId: final.speechId })
  const state: State = await admin.call('/state')
  assert.deepEqual(
    state.tasks.map((j) => j.capabilityId),
    ['order.query'],
  )
  assert.equal(state.events.filter((e) => e.type === 'asr.completed').length, 1)
  const overflow = once(first.socket, 'close')
  await input(first.socket, 3000)
  assert.equal((await first.next()).type, 'start')
  const error = await first.next(true)
  assert.equal(error.type, 'error')
  assert.match(error.text, /连续讲话过长/)
  await overflow
  assert.equal(listeners(), 0)
  const second = await open(id)
  await input(second.socket, 1100)
  assert.equal((await second.next()).type, 'start')
  second.socket.terminate()
  const deadline = performance.now() + 1500
  while (listeners() && performance.now() < deadline) await delay(10)
  assert.equal(listeners(), 0)
  assert.deepEqual(peaks, [3500])
  const last: State = await admin.call('/state')
  assert.equal(last.events.filter((e) => e.type === 'asr.completed').length, 1)
  assert.equal(last.tasks.length, 1)
})
