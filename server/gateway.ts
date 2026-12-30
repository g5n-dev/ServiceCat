import { pcmWave } from './pcm.ts'
import { checkMiniMax } from './minimax.ts'
import { MINIMAX_VOICE } from '../models.ts'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { commitPrivateFile } from './privateFile.ts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router, type ErrorRequestHandler, type Response } from 'express'
import { z } from 'zod'
import { meterGeneration } from './tokenMeter.ts'
import type { Generate, ModelConfig } from '../models.ts'
import type { State } from '../shared.ts'
import {
  chat,
  checkDashScope,
  discover,
  ModelError,
  speech,
  transcribe,
  transcribeWithEvidence,
  type Connection,
} from './model-transport.ts'

const inputSchema = z.object({
  provider: z.enum(['openai', 'ollama', 'anthropic', 'dashscope', 'minimax', 'vertex']),
  kind: z.enum(['chat', 'asr', 'tts']).default('chat'),
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(200),
  baseUrl: z.string().trim().max(1024),
  timeoutMs: z.number().int().min(1000).max(300000).default(45000),
  maxTokens: z.number().int().min(1).max(131072).default(1024),
  temperature: z
    .number()
    .min(0)
    .max(2)
    .nullish()
    .transform((value) => value ?? undefined),
  voice: z.string().trim().min(1).max(128).default('alloy'),
  stream: z.boolean().default(true),
  vision: z.boolean().optional(),
  active: z.boolean().optional(),
  apiKey: z
    .string()
    .trim()
    .max(4096)
    .regex(/^[!-~]*$/)
    .optional(),
  clearKey: z.boolean().optional(),
})

function checkUrl(input: string) {
  const url = URL.parse(input)
  if (!url || url.username || url.password || url.search || url.hash || /[?#]/.test(input))
    throw new ModelError('请输入完整服务地址，地址中不能包含密钥、查询参数或片段')
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    throw new ModelError('远程服务必须使用 HTTPS，本机服务可使用 HTTP')
  if (url.hostname.startsWith('token-plan.') || url.hostname === 'coding.dashscope.aliyuncs.com')
    throw new ModelError('请使用百炼按量付费端点和标准 API Key')
  return url.href.replace(/\/+$/, '')
}

function vault(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const masterPath = join(dir, 'master.key')
  const keysPath = join(dir, 'model-keys.json')
  const supplied = process.env.SERVICECAT_MASTER_KEY
  if (!supplied && !existsSync(masterPath)) {
    if (existsSync(keysPath)) throw new Error('缺少模型加密主密钥，请恢复备份或配置 SERVICECAT_MASTER_KEY')
    writeFileSync(masterPath, randomBytes(32), { flag: 'wx', mode: 0o600 })
  }
  const master = supplied ? Buffer.from(supplied, 'base64') : readFileSync(masterPath)
  if (master.length !== 32) throw new Error('SERVICECAT_MASTER_KEY 必须是 32 字节随机值的 Base64 编码')
  let keys: Record<string, string> = existsSync(keysPath) ? JSON.parse(readFileSync(keysPath, 'utf8')) : {}
  function encrypt(secret: string, scope = 'capability') {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', master, nonce)
    cipher.setAAD(Buffer.from(scope))
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')
  }
  function decrypt(input: string, scope = 'capability') {
    try {
      const payload = Buffer.from(input, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', master, payload.subarray(0, 12))
      cipher.setAAD(Buffer.from(scope))
      cipher.setAuthTag(payload.subarray(12, 28))
      return Buffer.concat([cipher.update(payload.subarray(28)), cipher.final()]).toString('utf8')
    } catch {
      throw new ModelError('凭证无法解密，请重新填写密钥或恢复加密主密钥', 500)
    }
  }
  const scope = (config: ModelConfig) => JSON.stringify([config.id, config.provider, config.baseUrl])
  function read(config: ModelConfig) {
    return config.hasKey ? decrypt(keys[config.id], scope(config)) : ''
  }
  function write(config: ModelConfig, key: string, commit: () => void) {
    if (!key && !keys[config.id]) return commit()
    const next = { ...keys }
    if (key) next[config.id] = encrypt(key, scope(config))
    else delete next[config.id]
    commitPrivateFile(keysPath, next, commit)
    keys = next
  }
  return { encrypt, decrypt, read, write }
}

function signalFor(res: Response) {
  if (res.destroyed) return AbortSignal.abort()
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  return controller.signal
}

type WriteEvent = (type: string, sessionId: string, data: Record<string, unknown>) => void

function modelFields({ id: modelId, provider, model, kind }: ModelConfig) {
  return { modelId, provider, model, kind }
}

export function createGateway({
  state,
  save,
  commitConfig,
  dataDir,
  emit,
  appendEvent,
}: {
  state: State
  save: () => void
  commitConfig?: (stage: () => void) => void
  dataDir: string
  emit?: WriteEvent
  appendEvent?: WriteEvent
}) {
  const keys = vault(dataDir)
  const router = Router()
  // Only probes and voice requests are observations. Model changes must
  // still be staged with the configuration and key they describe.
  function observe(res: Response, type: string, metrics: Record<string, unknown>) {
    const { model, session = '' } = res.locals
    // A rejected database write is not a second, failed provider request.
    delete res.locals.model
    const data = { ...modelFields(model), ...metrics }
    if (appendEvent) return appendEvent(type, session, data)
    emit?.(type, session, data)
    save()
  }
  const publicModels = () => state.models.map((config) => ({ ...config }))
  function find(id: string) {
    const model = state.models.find((m) => m.id === id)
    if (!model) throw new ModelError('找不到指定的模型连接', 404)
    return model
  }
  function resolve(kind: ModelConfig['kind'], id?: string): Connection {
    const config = id ? find(id) : state.models.find((m) => m.kind === kind && m.active)
    if (!config || config.kind !== kind) throw new ModelError('请先选择与用途相符的模型', 409)
    return { config, key: keys.read(config) }
  }

  function draft(body: unknown, id?: string, discovery = false): Connection {
    const saved = id ? find(id) : undefined
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ModelError('请填写模型参数')
    const values = { ...saved, ...body }
    if (discovery) {
      values.name ||= '连接测试'
      values.model ||= 'discovery'
    }
    if (values.provider === 'minimax') values.voice ??= MINIMAX_VOICE
    const parsed = inputSchema.safeParse(values)
    if (!parsed.success) throw new ModelError('请检查模型参数 · ' + parsed.error.issues[0].path.join('.'))
    const { apiKey, clearKey, active, ...data } = parsed.data
    if (saved && data.vision === undefined) data.vision = saved.vision
    data.baseUrl = checkUrl(data.baseUrl)
    if (data.provider === 'dashscope') {
      if (discovery) throw new ModelError('百炼语音识别使用固定模型，不支持获取模型列表')
      data.stream = false
    } else if (data.provider === 'minimax') {
      if (discovery) throw new ModelError('请从预设中选择 MiniMax 语音模型')
      data.stream = true
    } else if (data.provider !== 'openai' && data.kind !== 'chat')
      throw new ModelError('语音服务需要 OpenAI 兼容协议或百炼语音识别协议')
    if (saved && data.kind !== saved.kind) throw new ModelError('已保存的模型不能更改用途')
    if (data.provider === 'anthropic' && (data.temperature ?? 0) > 1)
      throw new ModelError('Anthropic 的温度应在 0 至 1 之间')
    if (apiKey?.startsWith('sk-sp-'))
      throw new ModelError('个人 Token Plan 请在运营助手中使用，后台调用请填写百炼标准 API Key')
    let key = apiKey || ''
    if (saved?.hasKey && !key && !clearKey) {
      if (saved.baseUrl !== data.baseUrl || saved.provider !== data.provider)
        throw new ModelError('更改服务地址或协议后，请重新输入密钥或选中移除密钥')
      key = keys.read(saved)
    }
    const makeDefault = active ?? saved?.active ?? !state.models.some((m) => m.kind === data.kind && m.active)
    const config = { ...data, id: saved?.id ?? randomUUID(), active: makeDefault, hasKey: !!key }
    if (config.provider === 'dashscope') checkDashScope({ config, key })
    if (config.provider === 'minimax') checkMiniMax({ config, key })
    return { config, key }
  }

  function commit(
    models: ModelConfig[],
    type: string,
    config: ModelConfig,
    metrics?: Record<string, unknown>,
  ) {
    const stage = () => {
      state.models = models
      emit?.(type, '', { ...modelFields(config), ...metrics })
    }
    if (commitConfig) return commitConfig(stage)
    // Standalone gateways may supply just an in-memory store.
    const before = state.models
    try {
      stage()
      save()
    } catch (error) {
      state.models = before
      throw error
    }
  }
  function upsert(config: ModelConfig, type: string, metrics?: Record<string, unknown>) {
    const models = state.models.map((m) => {
      if (m.id === config.id) return config
      return config.active && m.active && m.kind === config.kind ? { ...m, active: false } : m
    })
    if (!models.includes(config)) models.push(config)
    commit(models, type, config, metrics)
  }
  function persist({ config, key }: Connection, operator?: string) {
    const type = state.models.some((m) => m.id === config.id) ? 'model.updated' : 'model.created'
    keys.write(config, key, () => upsert(config, type, { active: config.active, operator }))
    return config
  }

  const generate: Generate = async (input) => {
    const start = input.startedAt ?? performance.now()
    let raw
    try {
      raw = await chat(resolve('chat', input.modelId), input)
    } finally {
      input.onGenerationEnd?.(raw)
    }
    const durationMs = Math.round(performance.now() - start)
    const result = await meterGeneration(input, raw)
    // Local counting is not part of provider response latency.
    if (input.startedAt !== undefined || result !== raw) result.modelDurationMs = durationMs
    return result
  }

  async function detectLocal() {
    const flag = join(dataDir, 'ollama.checked')
    if (existsSync(flag)) return
    writeFileSync(flag, '', { flag: 'wx', mode: 0o600 })
    if (state.models.length) return
    const local = draft({
      name: '本地 Ollama',
      baseUrl: 'http://127.0.0.1:11434',
      provider: 'ollama',
      model: 'qwen2.5:0.5b',
      temperature: 0.3,
    })
    const ids: string[] = await discover(local, AbortSignal.timeout(1200)).catch(() => [])
    const preferred = ids.includes(local.config.model)
      ? local.config.model
      : ids.find((id) => /^(qwen|llama|gemma|mistral|deepseek)/i.test(id) && !/cloud|embed|ocr/i.test(id))
    if (!preferred || state.models.length) return
    local.config.model = preferred
    local.config.name = 'Ollama · ' + preferred
    persist(local)
  }

  router.get('/', (_req, res) => res.json(publicModels()))
  router.post('/', (req, res) => res.status(201).json(persist(draft(req.body), res.locals.user?.name)))
  router.put('/:id', (req, res) => res.json(persist(draft(req.body, req.params.id), res.locals.user?.name)))
  for (const action of ['activate', 'deactivate']) {
    router.post(`/:id/${action}`, (req, res) => {
      const active = action === 'activate'
      const current = { ...find(req.params.id), active }
      upsert(current, active ? 'model.activated' : 'model.deactivated', { operator: res.locals.user?.name })
      res.json(res.locals.user?.role === 'operator' ? { ...current, baseUrl: '', hasKey: false } : current)
    })
  }
  router.delete('/:id', (req, res) => {
    const target = find(req.params.id)
    if (state.planners?.some((p) => p.modelId === target.id || p.reviewerId === target.id))
      throw new ModelError('仍有规划 Agent 绑定此模型，请先更改规划配置', 409)
    if (
      state.agents.some(
        (agent) =>
          agent.modelId === target.id ||
          agent.modelRoute?.alternatives.includes(target.id) ||
          agent.voiceOrchestration?.reflexModelId === target.id,
      )
    )
      throw new ModelError('仍有智能体绑定此模型，请先更改智能体的模型配置', 409)
    keys.write(target, '', () =>
      commit(
        state.models.filter((model) => model.id !== target.id),
        'model.deleted',
        target,
        { operator: res.locals.user?.name },
      ),
    )
    res.json({ ok: true })
  })

  router.post('/discover', async (req, res) => {
    const connection = draft(req.body, req.body?.id, true)
    res.json({ models: await discover(connection, signalFor(res)) })
  })
  router.post('/test', async (req, res) => {
    const connection = draft(req.body, req.body?.id)
    res.locals.model = connection.config
    const started = performance.now()
    const signal = signalFor(res)
    let text = ''
    if (connection.config.kind === 'asr') {
      await transcribe(connection, pcmWave(16000), 'audio/wav', signal)
      text = '语音识别接口已接受测试音频'
    } else if (connection.config.kind === 'tts') {
      const { audio } = await speech(connection, '你好，客服喵。', signal)
      text = `语音合成成功 · ${audio.byteLength} 字节`
    } else {
      const probe = await chat(connection, {
        messages: [{ role: 'user', content: '请只回复“连接成功”。' }],
        signal,
        onToken() {},
      })
      text = probe.text.slice(0, 160)
    }
    const latencyMs = Math.round(performance.now() - started)
    observe(res, 'model.tested', { latencyMs })
    res.json({ ok: true, text, latencyMs })
  })
  function voiceRoute(
    kind: 'tts' | 'asr',
    res: Response,
    { sessionId, modelId }: { sessionId?: string; modelId?: string },
  ) {
    const session = sessionId ? state.sessions?.find((s) => s.id === sessionId) : undefined
    if (session?.phone?.phase === 'ringing') throw new ModelError('请先模拟客户接听')
    const connection = resolve(kind)
    if (modelId && connection.config.id !== modelId)
      throw new ModelError('默认语音服务已更改，请重新开始', 409)
    res.locals.model = connection.config
    res.locals.session = session?.id
    return connection
  }
  router.post('/transcribe', async (req, res) => {
    const { data, mime } = req.body || {}
    if (
      typeof data !== 'string' ||
      typeof mime !== 'string' ||
      data.length > 14_000_000 ||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(data) ||
      data.length % 4 === 1 ||
      (data.endsWith('=') && data.length % 4 !== 0)
    )
      throw new ModelError('请提供不超过 10 MB 的 Base64 录音')
    const audio = Buffer.from(data, 'base64')
    if (!audio.length || audio.length > 10 * 1024 * 1024) throw new ModelError('录音为空或超过 10 MB')
    const connection = voiceRoute('asr', res, req.body)
    const started = performance.now()
    const speechId = req.body?.linkTurn === true ? randomUUID() : undefined
    const result = await transcribeWithEvidence(connection, audio, mime, signalFor(res))
    observe(res, req.body.partial === true ? 'asr.preview' : 'asr.completed', {
      ...(speechId ? { speechId } : {}),
      bytes: audio.length,
      latencyMs: Math.round(performance.now() - started),
    })
    res.json({ ...result, speechId })
  })
  router.post('/speech', async (req, res) => {
    const { text, sessionId, messageId, manual, attemptId, part } = req.body || {}
    if (typeof text !== 'string' || !text.trim() || text.length > 4096)
      throw new ModelError('朗读文本长度应在 1 至 4096 字之间')
    const message =
      typeof messageId === 'string'
        ? state.sessions?.find((s) => s.id === sessionId)?.messages.findLast((m) => m.id === messageId)
        : undefined
    const tagged = manual !== undefined || attemptId !== undefined || part !== undefined
    if (tagged) {
      if (typeof manual !== 'boolean' || !z.uuid().safeParse(attemptId).success)
        throw new ModelError('播放来源无效')
      const allowedReplay = manual && (res.locals.user?.role !== 'customer' || message?.outcome)
      const lead =
        part === 'lead' && !manual && message?.voiceLead && message.text.slice(0, message.voiceLead) === text
      if (
        !message ||
        (part !== undefined && !lead) ||
        (message.streaming && !lead) ||
        (!manual && message.interrupted) ||
        !message.text.includes(text) ||
        (message.role !== 'assistant' && !allowedReplay)
      )
        throw new ModelError('朗读内容与会话消息不匹配')
    }
    const connection = voiceRoute('tts', res, req.body)
    // Resolve the turn from the stored message. Untagged clients retain their
    // original attribution. Unlinked replays must not inherit the latest trace.
    const origin = manual || message?.role === 'assistant' ? message : undefined
    const turnId = origin?.role === 'user' ? origin.id : origin?.turnId
    if (tagged && !turnId) delete res.locals.session
    res.locals.synthesis = {
      ...(turnId && { turnId }),
      ...(tagged && { messageId, manual, attemptId }),
      ...(part && { part }),
    }
    const started = performance.now()
    const { audio, mime } = await speech(connection, text, signalFor(res))
    observe(res, 'tts.completed', {
      voice: connection.config.voice,
      ...res.locals.synthesis,
      bytes: audio.length,
      latencyMs: Math.round(performance.now() - started),
    })
    res.set('Cache-Control', 'no-store').type(mime).send(audio)
  })
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    // Closing a probe or stopping voice playback is a client cancellation.
    if (res.destroyed && error?.name === 'AbortError') return
    if (res.locals.model) {
      const type = _req.path === '/test' ? 'model.test' : res.locals.model.kind
      observe(res, type + '.failed', {
        ...(type === 'asr' && res.locals.session ? { speechId: randomUUID() } : {}),
        status: error.status ?? 500,
        ...res.locals.synthesis,
      })
    }
    if (error instanceof ModelError) res.status(error.status).json({ error: error.message })
    else next(error)
  }
  router.use(errors)
  return {
    router,
    generate,
    resolve,
    publicModels,
    detectLocal,
    encrypt: keys.encrypt,
    decrypt: keys.decrypt,
  }
}
