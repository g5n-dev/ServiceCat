import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { credential } from './httpFixture.ts'

test('浏览器语音只追加诊断事件，拒写终止本次连接而不残留假设或重写会话', { timeout: 10000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-diag-'))
  const originalPort = process.env.SERVICECAT_VOICE_PORT
  const originalPassword = process.env.SERVICECAT_ADMIN_PASSWORD
  const password = credential()
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const app = await createApp({ dataDir, detect: false, demos: false })
  const server = createServer(app.app).listen(0, '127.0.0.1')
  const stop = mountVoice(server, app)
  const mock = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  let client: WebSocket | undefined
  t.after(() => {
    stop()
    client?.terminate()
    for (const ws of mock.clients) ws.terminate()
    mock.close()
    server.closeAllConnections()
    server.close()
    app.close()
    if (originalPort === undefined) delete process.env.SERVICECAT_VOICE_PORT
    else process.env.SERVICECAT_VOICE_PORT = originalPort
    if (originalPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
    else process.env.SERVICECAT_ADMIN_PASSWORD = originalPassword
    rmSync(dataDir, { recursive: true, force: true })
  })
  await Promise.all([once(server, 'listening'), once(mock, 'listening')])
  const addr = server.address(),
    upstream = mock.address()
  assert.ok(addr && typeof addr !== 'string' && upstream && typeof upstream !== 'string')
  process.env.SERVICECAT_VOICE_PORT = String(upstream.port)
  const origin = 'http://127.0.0.1:' + addr.port
  let cookie = ''
  async function post(path: string, data: object) {
    const res = await fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(data),
    })
    assert.ok(res.ok)
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return res.json()
  }
  await post('auth/login', { name: 'admin', password })
  await post('models', {
    name: '受控识别',
    kind: 'asr',
    provider: 'openai',
    model: 'whisper-fixture',
    baseUrl: 'http://127.0.0.1:' + upstream.port + '/v1',
    active: true,
  })
  const { id } = await post('sessions', { agentId: 'mia', channel: 'voice' })
  const { store } = app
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
  assert.equal(await read(), 'start')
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
