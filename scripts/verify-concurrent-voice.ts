// node --import tsx scripts/verify-concurrent-voice.ts
// Independent guest sessions, a private Rust process and the installed local
// Whisper weights. No existing ServiceCat instance, account or microphone.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { cpus, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import type { State } from '../shared.ts'
import { defaultInterruption } from '../speech.ts'

const cases = [
  ['你好，请帮我查询一下昨天的订单。', /昨天.*订单/, 'order.query', /SC20260518.*未发货/],
  ['请帮我取消昨天的订单。', /取消.*昨天/, 'order.cancel', /人工审批.*尚未执行/],
  ['请帮我查询一下昨天的物流。', /昨天.*物流/, 'logistics.query', /SC20260518.*未发货/],
  ['你好，请帮我转人工客服。', /转.*人工/, 'human.transfer', /人工客服/],
  ['请问工作时间是多少？', /工作时间/, 'knowledge.query', /9.*21/],
  ['昨天的订单我要申请退款。', /昨天.*退款/, 'order.refund', /人工审批.*尚未执行/],
] as const
const normalize = (text: string) => text.normalize('NFKC').replace(/[\p{P}\s]/gu, '')
const frameMs = 20
const frameBytes = 640 // 16 kHz, mono, signed PCM16
const endMs = 800

function synthesize(directory: string, text: string, index: number) {
  const wav = join(directory, index + '.wav')
  execFileSync(
    '/usr/bin/say',
    ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', wav],
    { input: text },
  )
  const pcm = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-i',
    wav,
    '-ac',
    '1',
    '-ar',
    '16000',
    '-f',
    's16le',
    'pipe:1',
  ])
  // Align speech endpoints, not file endings, to exercise the decoder queue.
  let end = pcm.length
  while (end > 1 && Math.abs(pcm.readInt16LE(end - 2)) < 400) end -= 2
  assert.ok(end > 16000, '语音合成没有产生足够音频')
  return pcm.subarray(0, Math.min(pcm.length, end + frameBytes))
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  assert.ok(![4318, 4321, 4431, 4527].includes(port))
  return port
}

function client(root: string) {
  let cookie = ''
  return {
    get cookie() {
      return cookie
    },
    async call(path: string, data?: object) {
      const response = await fetch(root + path, {
        method: data ? 'POST' : 'GET',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      })
      assert.ok(response.ok, path + ' returned ' + response.status)
      const login = response.headers.get('set-cookie')
      if (login) cookie = login.split(';')[0]
      return response.json()
    },
  }
}

const host = 'http://127.0.0.1:'
const directory = mkdtempSync(join(tmpdir(), 'sc-concurrent-voice-'))
const password = randomBytes(24).toString('base64url')
process.env.SERVICECAT_ADMIN_PASSWORD = password
process.env.SERVICECAT_MASTER_KEY = randomBytes(32).toString('base64')
const sockets: WebSocket[] = []
const service = await createApp({ dataDir: directory, demos: false, detect: false })
const server = createServer(service.app)
const origin = host + (await listen(server))
const reservation = createServer()
const port = await listen(reservation)
await new Promise<void>((done) => reservation.close(() => done()))
process.env.SERVICECAT_VOICE_PORT = String(port)
const stopVoice = mountVoice(server, service)
const rust = spawn(
  resolve('voice/target/release/servicecat-voice'),
  [resolve('.data/models/ggml-base.bin'), String(port)],
  { stdio: ['ignore', 'ignore', 'pipe'], cwd: directory },
)
let error = ''
rust.stderr.on('data', (chunk) => {
  error = (error + chunk).slice(-2000)
})
const exit = new Promise<void>((resolve) => {
  rust.once('error', (e) => {
    error = e.message
    resolve()
  })
  rust.once('exit', () => resolve())
})
try {
  const clips = cases.map(([phrase], i) => synthesize(directory, phrase, i))
  const duration = Math.ceil(Math.max(...clips.map((clip) => clip.length)) / frameBytes) + 10
  const streams = clips.map((clip) => {
    const buffer = Buffer.alloc((duration + endMs / frameMs + 5) * frameBytes)
    clip.copy(buffer, duration * frameBytes - clip.length)
    return buffer
  })
  const baseUrl = host + port + '/v1'
  for (let attempt = 0; ; attempt++) {
    if (!rust.pid || rust.exitCode !== null || rust.signalCode !== null || attempt >= 150)
      throw new Error('独立 Rust 语音服务启动失败 ' + error)
    if (
      await fetch(baseUrl + '/models', { signal: AbortSignal.timeout(1000), redirect: 'error' })
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await delay(100)
  }
  const admin = client(origin + '/api')
  await admin.call('/auth/login', { name: 'admin', password })
  await admin.call('/models', {
    kind: 'asr',
    name: '独立本机语音识别',
    model: 'whisper-base',
    provider: 'openai',
    active: true,
    baseUrl,
    timeoutMs: 30000,
  })
  await admin.call('/interruption', { ...defaultInterruption, endMs })
  const channels = await Promise.all(
    cases.map(async () => {
      const guest = client(origin + '/api/client')
      const { user } = await guest.call('/auth/guest', {})
      const { id } = await guest.call('/sessions', { channel: 'voice' })
      const socket = new WebSocket(
        origin.replace(/^http:/, 'ws:') + '/api/client/voice/' + id + '?rate=16000',
        { origin, headers: { cookie: guest.cookie }, handshakeTimeout: 5000 },
      )
      sockets.push(socket)
      const packets = on(socket, 'message', { signal: AbortSignal.timeout(45000), close: ['close'] })
      async function next() {
        const packet = await packets.next()
        assert.ok(!packet.done, '语音连接提前关闭')
        const data = JSON.parse(String(packet.value[0])) as { type: string; text: string }
        assert.notEqual(data.type, 'error', data.text)
        return data
      }
      assert.equal((await next()).type, 'ready')
      return { socket, guest, id, owner: user.id, next }
    }),
  )
  assert.equal(new Set(channels.map((c) => c.id)).size, cases.length)
  assert.equal(new Set(channels.map((c) => c.owner)).size, cases.length)
  const started = performance.now()
  const receive = async () => {
    return Promise.all(
      channels.map(async ({ next, id, guest }) => {
        assert.equal((await next()).type, 'start')
        let previews = 0
        for (;;) {
          const packet = await next()
          if (packet.type === 'partial') {
            previews++
            if (packet.text.trim()) await guest.call('/sessions/' + id + '/partial', { text: packet.text })
            continue
          }
          assert.equal(packet.type, 'final')
          assert.ok(packet.text.trim(), '转写为空')
          const deliveredAt = performance.now()
          await guest.call('/sessions/' + id + '/messages', { text: packet.text })
          return { text: packet.text, previews, deliveredAt }
        }
      }),
    )
  }
  let speechEnd = 0
  async function send() {
    for (let i = 0; i < streams[0].length / frameBytes; i++) {
      const wait = started + (i + 1) * frameMs - performance.now()
      if (wait > 0) await delay(wait)
      if (i + 1 === duration) speechEnd = performance.now()
      channels.forEach(({ socket }, n) =>
        socket.send(streams[n].subarray(i * frameBytes, (i + 1) * frameBytes)),
      )
    }
  }
  const [results] = await Promise.all([receive(), send()])
  const state: State = await admin.call('/state')
  assert.equal(state.sessions.length, cases.length)
  assert.equal(state.tasks.length, cases.length, JSON.stringify(results))
  assert.equal(state.orders?.find((o) => o.id === 'SC20260518')?.status, '未发货')
  const records = await Promise.all(
    channels.map(async ({ id, owner, guest }, index) => {
      const [phrase, keywords, intent, answer] = cases[index]
      const { text, previews, deliveredAt } = results[index]
      assert.match(text, keywords, phrase + ' → ' + text)
      const session = state.sessions.find((s) => s.id === id)!
      assert.equal(session.ownerId, owner)
      assert.equal(session.messages.length, 2)
      assert.equal(session.messages[0].text, text)
      assert.match(session.messages[1].text, answer, phrase + ' → ' + text + ' → ' + session.messages[1].text)
      assert.equal(session.intents.at(-1)?.type, intent)
      const visible = await guest.call('/state')
      assert.deepEqual(
        visible.sessions.map((s: { id: string }) => s.id),
        [id],
      )
      assert.deepEqual(
        visible.sessions[0].messages.map((m: { text: string }) => m.text),
        session.messages.map((m) => m.text),
      )
      const task = state.tasks.find((t) => t.sessionId === id)!
      assert.equal(task.capabilityId, intent)
      const status = intent === 'order.cancel' || intent === 'order.refund' ? 'waiting_approval' : 'completed'
      assert.equal(task.status, status)
      assert.equal(session.status, intent === 'human.transfer' ? 'human' : 'active')
      assert.equal(task.input.text, text)
      if (phrase.includes('昨天')) assert.equal(task.input.orderId, 'SC20260518')
      const events = state.events.filter((e) => e.sessionId === id)
      const count = (type: string) => events.filter((e) => e.type === type).length
      for (const type of [
        'audio.configured',
        'audio.speech.started',
        'asr.completed',
        'message.received',
        'intent.recognized',
        'execution.' + status,
        'response.generated',
      ])
        assert.equal(count(type), 1, phrase + ' / ' + type)
      assert.equal(count('asr.preview'), previews)
      assert.equal(count('asr.failed') + count('asr.overloaded'), 0)
      const { queueMs, latencyMs } = events.find((e) => e.type === 'asr.completed')!.data
      assert.ok(Number.isFinite(queueMs) && Number.isFinite(latencyMs))
      return {
        phrase,
        text,
        exact: normalize(phrase) === normalize(text),
        intent,
        status,
        reply: session.messages[1].text,
        events: events.length,
        previews,
        queueMs: Number(queueMs),
        providerMs: Number(latencyMs),
        speechEndToFinalMs: Math.round(deliveredAt - speechEnd),
      }
    }),
  )
  const summary = (field: 'queueMs' | 'providerMs' | 'speechEndToFinalMs') => {
    const samples = records.map((r) => r[field]).sort((a, b) => a - b)
    const mid = samples.length / 2
    return {
      min: samples[0],
      median: (samples[Math.ceil(mid) - 1] + samples[Math.floor(mid)]) / 2,
      max: samples.at(-1),
    }
  }
  console.log(
    JSON.stringify(
      {
        concurrency: cases.length,
        verified: records.length,
        exactIgnoringPunctuationAndSpaces: records.filter((r) => r.exact).length,
        finalEvents: state.events.filter((e) => e.type === 'asr.completed').length,
        previewEvents: state.events.filter((e) => e.type === 'asr.preview').length,
        cpu: cpus()[0].model,
        node: process.version,
        model: 'Whisper base',
        source: 'macOS Tingting, PCM16 mono 16 kHz',
        frameMs,
        endMs,
        queueMs: summary('queueMs'),
        providerMs: summary('providerMs'),
        speechEndToFinalMs: summary('speechEndToFinalMs'),
        limits:
          '本机回环单批次，独立客户 WebSocket。按语义、实体和业务结果验收，逐字匹配另计。排队仅计 Node 入口等待，识别耗时包括 Rust 内部等待。使用合成语音与本机业务样例，不含真人麦克风、电话网络、回复合成或播放。',
        records,
      },
      null,
      2,
    ),
  )
} finally {
  for (const socket of sockets) socket.terminate()
  stopVoice()
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  service.close()
  if (rust.exitCode === null && rust.signalCode === null) rust.kill('SIGTERM')
  await exit
  rmSync(directory, { recursive: true, force: true })
}
