// Browser-level test with a generated WAV as the only microphone source.
// Run the Rust speech service first. This script never opens an existing Studio workspace.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser } from '@playwright/test'
import { sessionTraces, turnDag, nodeState } from '../sessionApm.ts'
import type { State } from '../shared.ts'

const customer = process.argv.includes('--customer')
const voicePort = Number(process.env.SERVICECAT_VOICE_PORT || 4321)
const baseUrl = 'http://127.0.0.1:' + voicePort + '/v1'
const provider = await fetch(baseUrl + '/models').catch(() => undefined)
assert.ok(provider?.ok, '请先启动本机语音服务 ' + baseUrl)
const reserved = createServer().listen(0, '127.0.0.1')
await once(reserved, 'listening')
const address = reserved.address()
assert.ok(address && typeof address !== 'string')
const port = address.port
await new Promise<void>((resolve) => reserved.close(() => resolve()))

const directory = mkdtempSync(join(tmpdir(), 'servicecat-voice-check-'))
const origin = 'http://127.0.0.1:' + port
const args = ['--import', 'tsx', 'server/index.ts']
if (!process.argv.includes('--built')) args.push('--dev')
const studio = spawn(process.execPath, args, {
  env: {
    ...process.env,
    SERVICECAT_DATA: directory,
    SERVICECAT_DETECT: '0',
    SERVICECAT_DEMOS: '0',
    SERVICECAT_ADMIN_PASSWORD: '',
    PORT: String(port),
  },
  stdio: 'inherit',
})
let browser: Browser | undefined
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (
      await fetch(origin + '/api/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    if (studio.exitCode !== null) throw new Error('临时工作区启动失败')
    await delay(100)
  }
  const sample = join(directory, 'utterance.wav')
  // Chrome reads the fake capture file when getUserMedia starts.
  browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + sample + '%noloop',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  })
  const page = await browser.newPage({ baseURL: origin, locale: 'zh-CN' })
  const client = page.request
  async function post(path: string, data: object) {
    const response = await client.post('/api/' + path, { data })
    if (!response.ok()) throw new Error(path + ' · ' + (await response.text()))
    return response
  }
  const password = readFileSync(join(directory, 'admin-password'), 'utf8').trim()
  await post('auth/login', { name: 'admin', password })
  for (const [kind, model] of [
    ['asr', 'whisper-base'],
    ['tts', 'macos-say'],
  ]) {
    await post('models', {
      kind,
      model,
      name: model,
      baseUrl,
      active: true,
      provider: 'openai',
      voice: 'Tingting',
    })
  }
  const text = '你好，请你帮我查询一下昨天的订单，看看有没有发货。'
  const audio = await post('models/speech', { text })
  execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-af',
      'adelay=1000:all=1,apad=pad_dur=30',
      sample,
    ],
    { input: await audio.body() },
  )
  const state = async () => (await (await client.get('/api/state')).json()) as State
  let rustSocket = false
  page.on('websocket', (socket) => {
    if (/\/api\/(?:client\/)?voice\//.test(socket.url())) rustSocket = true
  })
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.goto(customer ? '/chat' : '/studio#voice', { waitUntil: 'domcontentloaded' })
  if (customer) await page.getByRole('button', { name: '以访客身份咨询' }).click({ timeout: 12000 })
  await page.getByRole('button', { name: customer ? '语音咨询' : '开始对话' }).click({ timeout: 12000 })
  await page.getByRole('button', { name: customer ? '静音' : '关闭麦克风' }).waitFor({ timeout: 7000 })
  // A short answer needs only one synthesis. Ignore unrelated audio (e.g. a
  // greeting) and wait for the response belonging to the spoken turn.
  for (let i = 0; i < 150; i++) {
    if (errors.length) throw errors[0]
    const { events } = await state()
    const input = events.find((e) => e.type === 'message.received')
    if (input && events.some((e) => e.type === 'tts.completed' && e.traceId === input.traceId)) break
    const alert = (await page.locator('.voice-error,.voice-call .danger').allTextContents()).join(' ')
    if (alert) throw new Error(alert)
    await delay(200)
  }
  const snapshot = await state()
  const session = snapshot.sessions.find((s) => s.channel === 'voice')
  if (customer) await page.getByRole('button', { name: '返回文字' }).click({ timeout: 7000 })
  await page.getByRole('button', { name: customer ? '结束咨询' : '结束通话' }).click({ timeout: 7000 })
  if (errors.length) throw errors[0]
  assert.ok(session, '没有创建语音会话')
  const events = snapshot.events.filter((e) => e.sessionId === session.id)
  const count = (type: string) => events.filter((e) => e.type === type).length
  const query = session.messages.find((m) => m.role === 'user')?.text
  const answer = session.messages.find((m) => m.role === 'assistant')?.text
  console.log(
    JSON.stringify(
      {
        service: baseUrl,
        customer,
        rustSocket,
        sample: text,
        query,
        answer,
        partials: count('asr.partial.received'),
        revisions: count('intent.hypothesis.updated'),
        completed: count('execution.completed'),
        synthesized: count('tts.completed'),
      },
      null,
      2,
    ),
  )
  {
    assert.ok(rustSocket, '浏览器没有连接语音 WebSocket')
    assert.ok(
      events.some((e) => e.type === 'audio.configured' && e.data.engine === 'rust'),
      'Rust 音频流没有就绪',
    )
  }
  assert.ok(count('asr.partial.received') && count('intent.hypothesis.updated'), '未收到中途识别与意图更新')
  assert.equal(count('asr.completed'), 1)
  const trace = events.find((e) => e.type === 'message.received')!.traceId
  for (const type of [
    'audio.speech.started',
    'asr.completed',
    'intent.recognized',
    'policy.evaluated',
    'execution.completed',
    'response.generated',
    'tts.completed',
  ]) {
    assert.ok(
      events.some((e) => e.type === type && e.traceId === trace),
      '轮次链路缺少 ' + type,
    )
  }
  const group = sessionTraces(snapshot, session).find((g) => g.turn?.traceId === trace)
  assert.ok(group, '语音 APM 找不到输入轮次')
  const graph = turnDag(group)
  let previous: (typeof graph)[number] | undefined
  for (const kind of ['asr', 'input', 'intent', 'policy', 'tool', 'reply', 'tts']) {
    const node = graph.find((n) => n.kind === kind && (!previous || n.parents.includes(previous)))
    assert.ok(node, '语音 APM 缺少依赖 ' + kind)
    assert.equal(nodeState(node), 'ok')
    previous = node
  }
  assert.ok(query?.includes('订单'))
  assert.ok(session.intents.some((i) => i.type === 'order.query'))
  assert.equal(count('execution.completed'), 1)
  assert.ok(answer?.includes('SC20260518') && answer.includes('未发货'))
  assert.ok(count('tts.completed'), '未生成回复音频')
} finally {
  await browser?.close()
  if (studio.exitCode === null) {
    studio.kill('SIGTERM')
    await once(studio, 'exit')
  }
  rmSync(directory, { recursive: true, force: true })
}
