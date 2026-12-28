import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { once, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { pcmWave } from '../server/pcm.ts'
import { interimTranscript } from '../server/realtimePreview.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { credential } from './httpFixture.ts'

// Real HTTP, tenant, guest login, VAD bridge, realtime adapter and business
// runtime. Only the Rust microphone and the cloud are local protocol peers.
async function fixture(t: TestContext, tts = true, provider: 'dashscope' | 'openai' = 'dashscope') {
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
  const turns: { text: string; draft?: string; wait?: boolean }[] = []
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
          emit('conversation.item.input_audio_transcription.text', {
            text: turn.draft.slice(0, 2),
            stash: turn.draft.slice(2),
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
const options = { timeout: 15000 }
const query = '查订单 SC20260519'

test('长句上行 · 最后一次写完再提交，断开后丢弃积压和迟到的写入确认', () => {
  for (const cancel of [false, true]) {
    const input = realtimeInput(3)
    const sent: number[] = []
    let resume!: () => void
    input.push(Buffer.alloc(640, 1))
    input.push(Buffer.alloc(640, 2))
    input.attach({
      push(frame) {
        sent.push(frame[0])
        if (sent.length === 1) resume = input.pause()
      },
      finish: () => sent.push(-1),
    })
    input.push(Buffer.alloc(640, 3))
    input.finish()
    assert.deepEqual(sent, [1])
    if (cancel) input.close()
    resume()
    resume()
    assert.deepEqual(sent, cancel ? [1] : [1, 2, 3, -1])
  }
})

for (const provider of ['dashscope', 'openai'] as const) {
  test(provider + ' · 未提前发送的 60 秒话段按原顺序上传并只提交一次', options, async (t) => {
    const f = await fixture(t, true, provider)
    const mic = await f.open('hybrid')
    f.turns.push({ text: query })
    mic.send(1)
    const { speechId } = await mic.next('start')
    await until(() => f.events.includes('session.update'))
    assert.equal(f.audio.length, 0)
    mic.send(6)
    const final = await mic.next('final')
    assert.equal(final.text, query)
    assert.equal(final.speechId, speechId)
    const pcm = Buffer.concat(f.audio)
    const frameBytes = provider === 'openai' ? 960 : 640
    assert.equal(pcm.length, 3000 * frameBytes)
    for (let i = 0; i < 3000; i++) assert.equal(pcm.readUInt16LE(i * frameBytes), i)
    assert.equal(f.events.filter((s) => s === 'input_audio_buffer.commit').length, 1)
    assert.equal(f.session.messages.filter((m) => m.role === 'user').length, 1)
  })
}

test('实时中间稿 · 追加式转写去重，未授权早传时先等话段确认，替换式转写允许改口', () => {
  const seen: string[] = []
  const preview = interimTranscript((text) => seen.push(text), false)
  const delta = { type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1' }
  const first = { ...delta, event_id: 'a', delta: '查' }
  preview.update(first)
  preview.update(first)
  preview.update({ ...delta, event_id: 'b', delta: '订单' })
  assert.deepEqual(seen, [])
  preview.committed('u1')
  preview.update({ ...delta, event_id: 'c', text: '查', stash: '物流' }, 'u1')
  preview.update({ ...delta, event_id: 'd', text: '查物流', stash: ' SC20260519' }, 'u1')
  assert.deepEqual(seen, ['查订单', '查物流', '查物流 SC20260519'])
})

test('实时中间稿 · 话段错位和超长片段只撤销预判，不继续发布旧修订', () => {
  for (const invalid of [
    { item_id: 'u2', text: '其他话段' },
    { item_id: 'u1', text: '查'.repeat(251) },
  ]) {
    const seen: string[] = []
    const preview = interimTranscript((text) => seen.push(text), true)
    preview.update({ text: query, item_id: 'u1' })
    preview.update(invalid)
    preview.update({ text: '申请退款', item_id: 'u1' })
    preview.committed('u1')
    assert.deepEqual(seen, [query, ''])
  }
})
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('waiting for loopback result')
}

test(
  '访客混合语音 · 预判和只读快照不创建任务，终稿仅加句号时复用一次，无二次 ASR 或原声生成',
  options,
  async (t) => {
    const f = await fixture(t)
    const mic = await f.open('hybrid', true)
    f.turns.push({ text: query + '。', draft: query })
    mic.send(1)
    const { speechId } = await mic.next('start')
    mic.send(2)
    const draft = await mic.next('partial')
    assert.equal(draft.speechId, speechId)
    assert.deepEqual(draft.estimate, { labels: ['订单查询'], source: 'rules' })
    assert.equal(f.session.messages.length, 0)
    assert.equal(f.session.intents.length, 0)
    assert.equal(f.state.tasks.length, 0)
    assert.equal(Buffer.concat(f.audio).length, 4 * 640)
    mic.send(3)
    const final = await mic.next('final')
    assert.equal(final.routed, 'workspace')
    assert.equal(final.speechId, speechId)
    await until(() => f.session.messages.length >= 2 && !f.session.pendingReply)
    assert.equal(f.session.messages[0].caseInfo?.dispatch?.partial, 1)
    assert.equal(f.state.tasks.length, 1)
    assert.equal(Buffer.concat(f.audio).length, 8 * 640)
    assert.equal(f.events.filter((s) => s === 'input_audio_buffer.commit').length, 1)
    assert.ok(!f.events.includes('response.create'))
    await f.guest.call('/sessions/' + f.id + '/messages', { text: final.text, clientMessageId: speechId })
    assert.equal(f.state.tasks.length, 1)
    assert.equal(f.session.messages.length, 2)
  },
)

test('访客原声 · 仅问候播原声，改口丢弃旧快照，退款进入同一审批链', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('native', true)
  f.turns.push({ text: '你好' }, { text: '查订单 SC20260518', draft: query }, { text: '申请退款 SC20260518' })
  mic.send(5)
  const start = await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'native')
  const audio = await mic.next('audio')
  assert.equal(audio.speechId, start.speechId)
  assert.match(audio.audio, /^data:audio\/wav;base64,UklG/)
  const projection = (await f.guest.call('/state')).sessions[0]
  assert.equal(projection.messages[1].nativeVoice, true)
  assert.equal(projection.messages[1].id, audio.messageId)
  assert.equal(projection.messages[0].caseInfo, undefined)
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(3)
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => !f.session.pendingReply)
  assert.equal(f.session.messages[2].caseInfo?.dispatch?.partial, 0)
  assert.deepEqual(
    f.state.tasks.map((job) => job.input.orderId),
    ['SC20260518'],
  )
  mic.send(5)
  await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => f.state.tasks.length === 2)
  assert.equal(f.state.tasks.filter((job) => job.status === 'waiting_approval').length, 1)
  assert.equal(f.events.filter((e) => e === 'response.create').length, 1)
})

test('实时访问 · 未授权、无合成的混合模式、重复麦克风与无效预览均被拒绝', options, async (t) => {
  const f = await fixture(t, false)
  async function refused(method: string, extra = '') {
    const ws = f.connect(method, extra)
    await assert.rejects(once(ws, 'open'))
  }
  await refused('hybrid')
  await refused('other')
  await refused('native', '&method=hybrid')
  delete process.env.SERVICECAT_GUEST_REALTIME_EARLY
  await refused('native', '&early=1')
  delete process.env.SERVICECAT_GUEST_REALTIME_PROVIDER
  await refused('native')
  assert.equal((await f.guest.call('/state')).voice.realtime, undefined)
  process.env.SERVICECAT_GUEST_REALTIME_PROVIDER = 'dashscope'
  process.env.SERVICECAT_GUEST_REALTIME_EARLY = '1'
  const mic = await f.open('native', true)
  await refused('native')
  f.turns.push({ text: query, draft: query })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(4)
  await mic.next('error')
  assert.equal(f.events.includes('input_audio_buffer.commit'), false)
  assert.equal(f.state.tasks.length, 0)
})

test('实时语音 · 判尾前不发送未授权的前缀，连续起话保留两次终稿顺序', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid')
  f.turns.push({ text: query, wait: true }, { text: '嗯' })
  mic.send(1)
  const one = await mic.next('start')
  mic.send(2)
  await until(() => f.events.includes('session.update'))
  assert.equal(f.audio.length, 0)
  mic.send(3)
  await until(() => !!f.releases.length)
  mic.send(5)
  const two = await mic.next('start')
  f.releases[0]()
  assert.equal((await mic.next('final')).speechId, one.speechId)
  assert.equal((await mic.next('final')).speechId, two.speechId)
  assert.deepEqual(
    f.session.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [query, '嗯'],
  )
  assert.equal(f.state.tasks.length, 1)
})

test('实时语音 · 接管后立刻恢复也不能追认旧的退款话段', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('native')
  f.turns.push({ text: '申请退款 SC20260518', wait: true })
  mic.send(5)
  await mic.next('start')
  await until(() => !!f.releases.length)
  const closed = once(mic.socket, 'close')
  await f.admin.call('/sessions/' + f.id + '/takeover', {})
  await f.admin.call('/sessions/' + f.id + '/resume', {})
  f.releases[0]()
  await closed
  assert.equal(f.session.status, 'active')
  assert.equal(f.state.tasks.length, 0)
  assert.equal(f.session.messages.filter((m) => m.role === 'user').length, 0)
})

test('意图预判 · 工作区绑定的模型只收脱敏文字，结果计量，改口后只办终稿业务', options, async (t) => {
  const f = await fixture(t)
  await f.admin.call('/models', {
    name: '预判',
    kind: 'chat',
    model: 'intent-fixture',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:1/v1',
    active: true,
  })
  const id = f.state.models.find((m) => m.kind === 'chat')!.id
  process.env.SERVICECAT_VOICE_INTENT_MODEL = id
  let calls = 0
  f.service.guestVoice.generate = async (request) => {
    calls++
    assert.equal(request.outputLimit, 64)
    assert.equal(request.modelId, id)
    assert.equal(request.tools, undefined)
    assert.doesNotMatch(JSON.stringify(request.messages), /SC20260519|杭州|小喵/)
    return { text: '{"type":"order.query","slots":["orderId"]}', inputTokens: 7, outputTokens: 5 }
  }
  const mic = await f.open('hybrid', true)
  f.turns.push({ text: '查物流 SC20260519', draft: query })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  assert.equal((await mic.next('partial')).estimate.source, 'rules')
  assert.equal((await mic.next('partial')).estimate.source, 'both')
  assert.equal(f.state.tasks.length, 0)
  const usage = f.state.events.filter(
    (e) => e.type === 'model.completed' && e.data.source === 'intent.preview',
  )
  assert.equal(usage.length, 1)
  assert.equal(usage[0].data.inputTokens, 7)
  mic.send(3)
  const final = await mic.next('final')
  assert.deepEqual(final.estimate, { labels: ['物流查询'], source: 'rules' })
  await until(() => !f.session.pendingReply)
  assert.equal(calls, 1)
  assert.deepEqual(
    f.state.tasks.map((j) => j.capabilityId),
    ['logistics.query'],
  )
  assert.equal(f.session.messages[0].caseInfo?.dispatch?.partial, 0)
})

test('原声不替业务作承诺 · 核验失败交工作区，缺 TTS 只显示文字', options, async (t) => {
  const f = await fixture(t, false)
  const mic = await f.open('native')
  f.setOutput('已为您申请退款。')
  f.turns.push({ text: '你好' })
  mic.send(5)
  await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => f.session.messages.length === 2)
  assert.equal(f.state.tasks.length, 0)
  assert.equal(f.session.messages[0].caseInfo?.voiceRouting?.playback, 'none')
  assert.doesNotMatch(f.session.messages[1].text, /申请退款/)
  assert.equal(f.session.messages[1].nativeVoice, undefined)
})

test('分段撤销 · 访客关闭麦克风时，迟到的有效终稿也不能创建业务', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid', true)
  f.turns.push({ text: query, draft: query, wait: true })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(3)
  await until(() => !!f.releases.length)
  const closed = once(mic.socket, 'close')
  mic.socket.close()
  await closed
  f.releases[0]()
  await delay(35)
  assert.equal(f.session.messages.length, 0)
  assert.equal(f.state.tasks.length, 0)
})
