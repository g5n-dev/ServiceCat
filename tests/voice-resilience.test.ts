import { test } from 'node:test'
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket, WebSocketServer } from 'ws'
import { credential } from './httpFixture.ts'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

test(
  'stalled engine, slow browser and shutdown release the voice bridge and active transcription',
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-voice-resilience-'))
    const originalPort = process.env.SERVICECAT_VOICE_PORT
    const originalPassword = process.env.SERVICECAT_ADMIN_PASSWORD
    const password = credential()
    process.env.SERVICECAT_ADMIN_PASSWORD = password
    const service = await createApp({ dataDir: dir, detect: false, demos: false })
    const server = createServer(service.app)
    const origin = 'http://127.0.0.1:' + (await listen(server))
    const stop = mountVoice(server, service)
    let started!: () => void, aborted!: () => void
    const decoding = new Promise<void>((r) => {
      started = r
    })
    const cancelled = new Promise<void>((r) => {
      aborted = r
    })
    let hold = false
    let transcriptions = 0
    const engine = createServer((req, res) => {
      transcriptions++
      req.resume()
      if (hold) {
        res.on('close', () => {
          if (!res.writableEnded) aborted()
        })
        started()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ text: '正常' }))
    })
    const port = await listen(engine)
    process.env.SERVICECAT_VOICE_PORT = String(port)
    const ws = new WebSocketServer({ server: engine, autoPong: false })
    const clients: WebSocket[] = []
    let fault: 'config' | 'pong' | 'legacySplit' | 'none' = 'none'
    ws.on('connection', (peer) => {
      const mode = fault
      peer.on('ping', (data) => {
        if (mode !== 'pong') peer.pong(data)
      })
      peer.on('message', (data, binary) => {
        if (binary) peer.send(mode === 'legacySplit' ? Buffer.alloc(44 + 20 * 32000) : data)
        else if (mode !== 'config') peer.send('configured')
      })
    })
    t.after(async () => {
      stop()
      for (const client of clients) client.terminate()
      for (const peer of ws.clients) peer.terminate()
      ws.close()
      for (const source of [server, engine]) {
        source.closeAllConnections()
        await new Promise<void>((resolve) => source.close(() => resolve()))
      }
      service.close()
      if (originalPort === undefined) delete process.env.SERVICECAT_VOICE_PORT
      else process.env.SERVICECAT_VOICE_PORT = originalPort
      if (originalPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
      else process.env.SERVICECAT_ADMIN_PASSWORD = originalPassword
      rmSync(dir, { recursive: true, force: true })
    })
    let cookie = ''
    async function post(path: string, body: object) {
      const res = await fetch(origin + '/api/' + path, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.ok(res.ok)
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return res.json()
    }
    await post('auth/login', { name: 'admin', password })
    await post('models', {
      name: '本机测试',
      kind: 'asr',
      provider: 'openai',
      model: 'whisper-fixture',
      baseUrl: 'http://127.0.0.1:' + port + '/v1',
      active: true,
    })
    const { id } = await post('sessions', { channel: 'voice', agentId: 'mia' })
    async function connect(mode: typeof fault, autoPong = true) {
      fault = mode
      const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/voice/' + id + '?rate=16000', {
        origin,
        headers: { cookie },
        autoPong,
      })
      clients.push(socket)
      const messages = on(socket, 'message', { close: ['close'] })
      const closed = once(socket, 'close')
      async function next() {
        const result = await messages.next()
        assert.ok(!result.done)
        return JSON.parse(String(result.value[0]))
      }
      if (mode === 'config') await once(ws, 'connection')
      else assert.equal((await next()).type, 'ready')
      return { socket, next, closed }
    }
    const legacy = await connect('legacySplit')
    legacy.socket.send(Buffer.alloc(640))
    const refused = await legacy.next()
    assert.equal(refused.type, 'error')
    assert.match(refused.text, /无法确认长句结束/)
    await legacy.closed
    assert.equal(transcriptions, 0)
    assert.equal(service.store.speechListeners.size, 0)
    const start = performance.now()
    const config = await connect('config')
    const hung = await connect('pong')
    const slow = await connect('none', false)
    const live = await connect('none')
    assert.equal(service.store.speechListeners.size, 4)
    assert.equal((await config.next()).type, 'error')
    await config.closed
    t.diagnostic('unacknowledged configuration closed after ' + Math.round(performance.now() - start) + 'ms')
    assert.equal(service.store.speechListeners.size, 3)
    for (const peer of [hung, slow]) {
      assert.equal((await peer.next()).type, 'error')
      await peer.closed
    }
    t.diagnostic('missed heartbeats closed after ' + Math.round(performance.now() - start) + 'ms')
    assert.equal(service.store.speechListeners.size, 1)
    live.socket.send(Buffer.alloc(640))
    assert.equal((await live.next()).text, '正常')
    hold = true
    live.socket.send(Buffer.alloc(640))
    await decoding
    const closing = performance.now()
    stop()
    assert.equal(server.listenerCount('upgrade'), 0)
    assert.equal(service.store.speechListeners.size, 0)
    await Promise.all([live.closed, cancelled])
    t.diagnostic('live decoder connection cancelled after ' + Math.round(performance.now() - closing) + 'ms')
  },
)
