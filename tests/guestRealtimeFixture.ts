import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { pcmWave } from '../server/pcm.ts'
import { credential } from './httpFixture.ts'

// Real HTTP, tenant, guest login, VAD bridge, realtime adapter and business
// runtime. Only the Rust microphone and the cloud are local protocol peers.
export async function realtimeFixture(
  t: { after(cleanup: () => void): void },
  tts = true,
  provider: 'dashscope' | 'openai' = 'dashscope',
) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-guest-speech-'))
  const gate = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const model = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await Promise.all([once(gate, 'listening'), once(model, 'listening')])
  const port = (server: WebSocketServer) => (server.address() as AddressInfo).port
  const password = credential()
  const settings = {
    SERVICECAT_VOICE_PORT: String(port(gate)),
    SERVICECAT_GUEST_REALTIME_PROVIDER: provider,
    SERVICECAT_REALTIME_URL: 'ws://127.0.0.1:' + port(model) + '/?model=gpt-realtime',
    SERVICECAT_REALTIME_KEY: 'local-loopback-only',
    SERVICECAT_GUEST_REALTIME_EARLY: '1',
    SERVICECAT_VOICE_INTENT_MODEL: '',
    SERVICECAT_DASHSCOPE_REALTIME_URL: 'ws://127.0.0.1:' + port(model) + '/?model=qwen-fixture',
    SERVICECAT_DASHSCOPE_REALTIME_KEY: 'local-loopback-only',
    SERVICECAT_ADMIN_PASSWORD: password,
  }
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  const service = await createApp({ dataDir: dir, detect: false, demos: false })
  const server = createServer(service.app)
  const stop = mountVoice(server, service)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const sockets: WebSocket[] = []
  t.after(() => {
    for (const client of sockets) client.terminate()
    stop()
    for (const upstream of [gate, model]) {
      for (const peer of upstream.clients) peer.terminate()
      upstream.close()
    }
    server.closeAllConnections()
    server.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function client(root: string) {
    let cookie = ''
    return {
      get cookie() {
        return cookie
      },
      async call(path: string, body?: object) {
        const res = await fetch(origin + root + path, {
          headers: { cookie, 'content-type': 'application/json' },
          method: body ? 'POST' : 'GET',
          body: body ? JSON.stringify(body) : undefined,
        })
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
        const data = await res.json()
        assert.ok(res.ok, path + ' ' + JSON.stringify(data.error))
        return data
      },
    }
  }
  const admin = client('/api')
  await admin.call('/auth/login', { name: 'admin', password })
  if (tts)
    await admin.call('/models', {
      name: '本机语音合成',
      kind: 'tts',
      model: 'voice',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      active: true,
    })
  const guest = client('/api/client')
  await guest.call('/auth/guest', {})
  const { id } = await guest.call('/sessions', { channel: 'voice' })
  const session = service.store.getSession(id)!
  const { state } = service.store
  const frames = (n: number, value = 23) => {
    const wav = pcmWave(640 * n)
    wav.fill(value, 44)
    return wav
  }
  gate.on('headers', (headers) => headers.push('x-servicecat-endpoints: 1'))
  gate.on('connection', (peer) => {
    peer.on('message', (msg, binary) => {
      if (!binary) return peer.send('configured')
      const code = (msg as Buffer)[0]
      if (code === 1 || code === 5) peer.send('start')
      if (code === 2) {
        peer.send('preview')
        peer.send(frames(4))
      }
      if (code === 6) {
        const wav = frames(3000)
        for (let i = 0; i < 3000; i++) wav.writeUInt16LE(i, 44 + i * 640)
        return peer.send(wav)
      }
      if (code >= 3) peer.send(frames(8, code === 4 ? 80 : 23))
    })
  })
  const events: string[] = []
  const audio: Buffer[] = []
  let generation = '你好，有什么可以帮您？'
  const turns: { text: string; draft?: string; revisions?: string[]; wait?: boolean }[] = []
  const releases: (() => void)[] = []
  model.on('connection', (peer) => {
    const turn = turns.shift()
    assert.ok(turn, 'unexpected second realtime call')
    const emit = (type: string, data: object = {}) => peer.send(JSON.stringify({ type, ...data }))
    let previewed = false
    peer.on('message', (raw) => {
      const event = JSON.parse(String(raw))
      events.push(event.type)
      if (event.type === 'session.update') {
        assert.equal(event.session.tools, undefined)
        const input = provider === 'openai' ? event.session.audio.input : event.session
        assert.equal(input.turn_detection, null)
        emit('session.updated')
      }
      if (event.type === 'input_audio_buffer.append') {
        audio.push(Buffer.from(event.audio, 'base64'))
        if (turn.draft && !previewed) {
          previewed = true
          for (const draft of [turn.draft, ...(turn.revisions ?? [])])
            emit('conversation.item.input_audio_transcription.text', {
              text: draft.slice(0, 2),
              stash: draft.slice(2),
              item_id: 'a',
            })
        }
      }
      if (event.type === 'input_audio_buffer.commit') {
        const final = () => {
          if (peer.readyState !== WebSocket.OPEN) return
          emit('input_audio_buffer.committed', { item_id: 'a' })
          emit('conversation.item.input_audio_transcription.completed', {
            transcript: turn.text,
            item_id: 'a',
          })
        }
        if (turn.wait) releases.push(final)
        else final()
      }
      if (event.type === 'response.create') {
        emit('response.audio.delta', { delta: Buffer.alloc(3200, 22).toString('base64') })
        emit('response.audio_transcript.done', { transcript: generation })
        emit('response.done', { response: { status: 'completed' } })
      }
    })
  })
  function connect(method: string, extra = '', cookie = guest.cookie) {
    const url =
      origin.replace('http:', 'ws:') +
      '/api/client/voice/' +
      id +
      '?turns=1&rate=16000&method=' +
      method +
      extra
    const socket = new WebSocket(url, { origin, headers: { cookie } })
    sockets.push(socket)
    return socket
  }
  async function open(method: 'native' | 'hybrid', early = false) {
    const socket = connect(method, early ? '&early=1' : '')
    const messages = on(socket, 'message', { close: ['close'] })
    async function next(type: string) {
      const r = await messages.next()
      assert.ok(!r.done, 'socket closed before ' + type)
      const event = JSON.parse(String(r.value[0]))
      assert.equal(event.type, type, JSON.stringify(event).slice(0, 200))
      return event
    }
    const ready = await next('ready')
    assert.equal(ready.method, method)
    assert.equal(ready.early, early)
    return {
      socket,
      next,
      send(code: number) {
        socket.send(Buffer.of(code))
      },
    }
  }
  return {
    origin,
    password,
    service,
    guest,
    admin,
    session,
    state,
    id,
    turns,
    events,
    audio,
    releases,
    open,
    connect,
    setOutput(value: string) {
      generation = value
    },
  }
}
