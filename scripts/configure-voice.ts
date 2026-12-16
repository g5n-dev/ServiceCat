// Configure a running local Studio through its ordinary administrator API.
// This command neither writes passwords nor shares the browser's signed-in session.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import type { ModelConfig } from '../models.ts'

const { values } = parseArgs({
  options: {
    'studio-port': { type: 'string' },
    'voice-port': { type: 'string' },
    'data-dir': { type: 'string' },
    voice: { type: 'string' },
    prompt: { type: 'boolean' },
    help: { type: 'boolean' },
  },
})

async function administratorPassword() {
  const path = resolve(values['data-dir'] || process.env.SERVICECAT_DATA || '.data', 'admin-password')
  if (!values.prompt && existsSync(path)) return readFileSync(path, 'utf8').trim()
  if (!process.stdin.isTTY) throw new Error('请在本机交互式终端运行并输入管理员密码。')
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done()
    },
  })
  const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 })
  process.stdout.write('Studio 管理员密码（输入时不显示） ')
  try {
    return await terminal.question('')
  } finally {
    terminal.close()
    process.stdout.write('\n')
  }
}

async function configure() {
  const studioPort = Number(values['studio-port'] || process.env.PORT || 4318)
  const voicePort = Number(values['voice-port'] || process.env.SERVICECAT_VOICE_PORT || 4321)
  const service = 'http://127.0.0.1:' + studioPort
  const baseUrl = 'http://127.0.0.1:' + voicePort + '/v1'
  const voice = values.voice || 'Tingting'
  const profiles = [
    { kind: 'asr', name: 'Whisper · Rust', model: 'whisper-base' },
    { kind: 'tts', name: 'macOS · ' + voice, model: 'macos-say' },
  ]
  const health = await fetch(service + '/api/health', {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  }).catch(() => undefined)
  if (!health?.ok || !(await health.json())?.ok) throw new Error('请先启动本机 Studio ' + service)
  const voiceModels = await fetch(baseUrl + '/models', {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  }).catch(() => undefined)
  if (!voiceModels?.ok) throw new Error('请先启动本机语音服务 ' + baseUrl)
  const ids = (await voiceModels.json()).data.map((m: { id: string }) => m.id)
  if (!profiles.every((p) => ids.includes(p.model)))
    throw new Error('语音服务缺少所需模型，请检查端口与模型类型。')
  const login = await fetch(service + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify({ name: 'admin', password: await administratorPassword() }),
  })
  if (!login.ok) throw new Error('管理员登录失败，请使用 --prompt 选项手动输入密码。')
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  if (!cookie) throw new Error('登录未返回会话。')
  async function api<T>(path: string, data?: object, method = data ? 'POST' : 'GET'): Promise<T> {
    const response = await fetch(service + '/api/' + path, {
      method,
      redirect: 'error',
      headers: { cookie: cookie!, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(60000),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result?.error || '请求失败 · ' + path)
    return result
  }
  try {
    const models = await api<ModelConfig[]>('models')
    const drafts = profiles.map((profile) => {
      const current = models.find(
        (m) =>
          m.kind === profile.kind &&
          m.model === profile.model &&
          m.baseUrl === baseUrl &&
          m.provider === 'openai' &&
          !m.hasKey,
      )
      return {
        ...profile,
        name: current?.name || profile.name,
        id: current?.id,
        voice,
        active: true,
        baseUrl,
        provider: 'openai',
      }
    })
    // Exercise both providers before changing either workspace default.
    for (const draft of drafts) {
      const check = await api<{ latencyMs: number }>('models/test', draft)
      console.log(draft.name + ' 连接测试通过 · ' + check.latencyMs + ' ms')
    }
    for (const draft of drafts) {
      const path = draft.id ? 'models/' + draft.id : 'models'
      await api(path, draft, draft.id ? 'PUT' : 'POST')
    }
    const after = await api<ModelConfig[]>('models')
    for (const draft of drafts) {
      const actual = after.filter((m) => m.kind === draft.kind && m.active)
      if (actual.length !== 1 || actual[0].baseUrl !== baseUrl || actual[0].model !== draft.model)
        throw new Error('未能确认默认语音模型，请在 Studio 检查。')
    }
    console.log('默认语音识别和合成已更新 · ' + service + '/studio#voice')
  } finally {
    await api('auth/logout', {})
  }
}

if (values.help) {
  console.log(
    'tsx scripts/configure-voice.ts [--studio-port 4318] [--voice-port 4321] [--data-dir .data] [--voice Tingting] [--prompt]',
  )
} else {
  try {
    await configure()
  } catch (error) {
    console.error(error instanceof Error ? error.message : '语音配置失败')
    process.exitCode = 1
  }
}
