import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { once, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { credential } from './httpFixture.ts'

async function voiceClient(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-diag-'))
  const originalPassword = process.env.SERVICECAT_ADMIN_PASSWORD
  const password = credential()
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const app = await createApp({ dataDir, detect: false, demos: false })
  const server = createServer(app.app).listen(0, '127.0.0.1')
  const stop = mountVoice(server, app)
  t.after(() => {
    stop()
    server.closeAllConnections()
    server.close()
    app.close()
    if (originalPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
    else process.env.SERVICECAT_ADMIN_PASSWORD = originalPassword
    rmSync(dataDir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:' + addr.port
  let cookie = ''
  async function post(path: string, data: object, status?: number) {
    const res = await fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(data),
    })
    if (status) assert.equal(res.status, status)
    else assert.ok(res.ok, path + ' ' + res.status)
    if (res.headers.get('content-type')?.startsWith('audio/')) return Buffer.from(await res.arrayBuffer())
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return res.json()
  }
  await post('auth/login', { name: 'admin', password })
  return { dataDir, post, store: app.store, origin, cookie }
}

test('浏览器语音只追加诊断事件，拒写终止本次连接而不残留假设或重写会话', { timeout: 10000 }, async (t) => {
  const { post, store, origin, cookie } = await voiceClient(t)
  const originalPort = process.env.SERVICECAT_VOICE_PORT
  const mock = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  let client: WebSocket | undefined
  t.after(() => {
    client?.terminate()
    for (const ws of mock.clients) ws.terminate()
    mock.close()
    if (originalPort === undefined) delete process.env.SERVICECAT_VOICE_PORT
    else process.env.SERVICECAT_VOICE_PORT = originalPort
  })
  await once(mock, 'listening')
  const upstream = mock.address()
  assert.ok(upstream && typeof upstream !== 'string')
  process.env.SERVICECAT_VOICE_PORT = String(upstream.port)
  await post('models', {
    name: '受控识别',
    kind: 'asr',
    provider: 'openai',
    model: 'whisper-fixture',
    baseUrl: 'http://127.0.0.1:' + upstream.port + '/v1',
    active: true,
  })
  const { id } = await post('sessions', { agentId: 'mia', channel: 'voice' })
  const session = store.getSession(id)!
  let snapshots = 0
  Object.defineProperty(session, 'toJSON', {
    value() {
      snapshots++
      return { ...session }
    },
  })
  mock.on('connection', (ws) => {
    ws.once('message', () => {
      ws.send('configured')
      ws.send('start')
    })
  })
  client = new WebSocket(origin.replace('http:', 'ws:') + '/api/voice/' + id + '?rate=16000', {
    origin,
    headers: { cookie },
  })
  const stream = on(client, 'message', { close: ['close'], signal: AbortSignal.timeout(5000) })
  const read = async () => {
    const row = await stream.next()
    assert.ok(!row.done)
    return JSON.parse(String(row.value[0])).type
  }
  assert.equal(await read(), 'ready')
  assert.equal(await read(), 'start')
  assert.equal(snapshots, 0)
  const first = store.state.events.find((e) => e.type === 'audio.speech.started' && e.sessionId === id)!
  assert.ok(first.traceId)
  const append = store.appendEvent
  // Force the second observation to fail inside the transaction.
  store.appendEvent = (type, session, data) => append(type, session, { ...data, invalid: 1n })
  const closed = once(client, 'close')
  const [peer] = mock.clients
  peer.send('start')
  // The browser must never acknowledge a speech segment whose trace rolled back.
  assert.equal(await read(), 'error')
  await closed
  assert.equal(snapshots, 0)
  assert.equal(
    store.state.events.filter((e) => e.type === 'audio.speech.started' && e.sessionId === id).length,
    1,
  )
  append('asr.partial.received', id, {})
  assert.equal(store.state.events.at(-1)?.traceId, first.traceId)
})

test(
  'HTTP 语音及探针独立落库，写失败不伪造服务故障，迟到的 TTS 仍归原轮次',
  { timeout: 10000 },
  async (t) => {
    const { post, store, dataDir } = await voiceClient(t)
    const payload = Buffer.from('fixture-response')
    let bad = false
    const provider = createServer((req, res) => {
      req.resume()
      if (bad) return res.end('{}')
      if (req.url === '/audio/speech')
        return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(payload)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"text":"识别内容"}')
    }).listen(0, '127.0.0.1')
    t.after(() => {
      provider.closeAllConnections()
      provider.close()
    })
    await once(provider, 'listening')
    const addr = provider.address()
    assert.ok(addr && typeof addr !== 'string')
    const config = {
      provider: 'openai',
      name: 'fixture',
      model: 'fixture',
      baseUrl: 'http://127.0.0.1:' + addr.port,
    }
    const { id: modelId } = await post('models', { ...config, kind: 'asr' })
    await post('models', { ...config, kind: 'tts' })
    const { id: sessionId } = await post('sessions', { agentId: 'mia', channel: 'voice' })
    const session = store.getSession(sessionId)!
    for (const id of ['first', 'second']) {
      session.messages.push({ id, role: 'user', text: id, createdAt: Date.now() })
      session.messages.push({
        id: 'reply-' + id,
        role: 'assistant',
        turnId: id,
        text: '答复',
        createdAt: Date.now(),
      })
      store.commitSession(session, () => store.emit('message.received', sessionId, { messageId: id }))
    }
    const [first, second] = store.state.events.filter(
      (e) => e.sessionId === sessionId && e.type === 'message.received',
    )
    let snapshots = 0
    for (const target of [session, store.state.orders])
      Object.defineProperty(target, 'toJSON', {
        configurable: true,
        value() {
          snapshots++
          return Array.isArray(target) ? [...target] : { ...target }
        },
      })
    const clip = { sessionId, data: 'Zml4dHVyZQ==', mime: 'audio/wav', linkTurn: true }
    const reply = { sessionId, text: '答复', messageId: 'reply-first' }
    const before = store.state.events.length
    const db = new DatabaseSync(join(dataDir, 'studio.sqlite'))
    try {
      db.exec(`CREATE TRIGGER reject_asr BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type') = 'asr.completed'
      BEGIN SELECT RAISE(ABORT,'reject_observation'); END`)
      await post('models/transcribe', clip, 400)
      assert.equal(store.state.events.length, before)
    } finally {
      db.exec('DROP TRIGGER IF EXISTS reject_asr')
      db.close()
    }
    await post('models/test', { id: modelId })
    const { speechId } = await post('models/transcribe', clip)
    assert.ok(speechId)
    assert.deepEqual(await post('models/speech', reply), payload)
    bad = true
    await post('models/transcribe', clip, 502)
    await post('models/speech', reply, 502)
    const events = store.state.events.slice(before)
    assert.deepEqual(
      events.map((e) => e.type),
      ['model.tested', 'asr.completed', 'tts.completed', 'asr.failed', 'tts.failed'],
    )
    assert.equal(events[1].traceId, speechId)
    assert.equal(events[2].traceId, first.traceId)
    assert.notEqual(events[3].traceId, second.traceId)
    assert.equal(events[4].traceId, first.traceId)
    assert.equal(snapshots, 0)
  },
)
