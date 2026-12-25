import { createSampler, type Exporter } from './performance.ts'
import { briefSchema, checkBrief } from './brief.ts'
import { candidates } from './candidates.ts'
import { createSim } from './sim.ts'
import { evidenceRoutes } from './evidence.ts'
import { createExploration } from './exploration.ts'
import { createCopilot } from './copilot.ts'
import { sandboxSchema } from './sandbox.ts'
import { createEntry, isEntry } from './entry.ts'
import { estimate, modelUsage } from '../usage.ts'
import { library, knowledgeService } from './knowledge.ts'
import { mkdirSync } from 'node:fs'
import { tenants } from './tenants.ts'
import type { Credentials } from './auth.ts'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import express, { type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import { clientRoute, createAuth, type User } from './auth.ts'
import { mayUse, permit, project, projectSession } from './access.ts'
import type { Changes, Token } from './store.ts'
import { openStore } from './store.ts'
import { createRuntime } from './runtime.ts'
import { forkSession } from './sessionFork.ts'
import { actionReceipt, receiptDecision, ReceiptConflict } from './tasks.ts'
import { speechDecision } from './speechDecision.ts'
import { badCaseRoutes } from './badcases.ts'
import { cardRoutes } from './cards.ts'
import { createChallenges } from './challenges.ts'
import { createTraining } from './training.ts'
import { trainingSampling } from './trainingSampling.ts'
import { createGateway } from './gateway.ts'
import { qualityRoutes } from './quality.ts'
import { qualityAutomation } from './qualityAutomation.ts'
import { intentDiscovery } from './intentDiscovery.ts'
import { frequencyQuery, frequencyReport } from './frequency.ts'
import { prepareQuestions } from './frequencyFacts.ts'
import type { Generate } from '../models.ts'
import { configuration, check, id, parsePolicy } from './config.ts'
import type { Session, State } from '../shared.ts'

const message = z.string().trim().max(12000)
const attachmentMime = z.enum([
  'image/png',
  'image/webp',
  'image/jpeg',
  'text/plain',
  'text/csv',
  'text/markdown',
])
const clientId = z.uuid().optional()
// Scoped identifiers survive restarts without another table or a retry window.
// Only the submitted UUID is sent back to clients, never the sender's account ID.
function deliveryId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}
// Optional evidence can make a turn more conservative. It never grants
// permission to execute a tool or replaces the policy's intent threshold.
const confidence = z.number().min(0).max(1).optional()
const recognitionInput = z
  .strictObject({
    confidence,
    minSegmentConfidence: confidence,
    incompleteAlternatives: z.boolean().optional(),
    alternatives: z
      .array(z.strictObject({ text: z.string().trim().min(1).max(500), confidence }))
      .max(3)
      .optional(),
  })
  .optional()
const input = z.object({
  recognition: recognitionInput,
  clientMessageId: clientId,
  text: message,
  attachments: z
    .array(
      z
        .object({
          name: z.string().max(255),
          mime: attachmentMime,
          url: z
            .string()
            .max(2800000)
            .regex(/^data:(image\/(?:png|jpeg|webp)|text\/(?:plain|csv|markdown));base64,[a-zA-Z0-9+/]+=*$/),
        })
        .refine((file) => file.url.startsWith('data:' + file.mime + ';')),
    )
    .max(3)
    .default([]),
})
const create = z.object({
  brief: briefSchema.optional(),
  agentId: id,
  name: z.string().trim().max(60).default(''),
  channel: z.enum(['chat', 'voice', 'phone', 'avatar', 'webhook']).default('chat'),
  simulation: z
    .strictObject({
      delayMs: z.number().int().min(0).max(30000),
      fail: z.boolean(),
      sandbox: sandboxSchema.optional(),
    })
    .optional(),
})
export function usage(state: State) {
  const rows = state.modelUsage ?? state.events.filter((e) => e.type === 'model.completed').map(modelUsage)
  return estimate(rows, state.settings).total
}
type Options = {
  telemetry?: Exporter
  dataDir: string
  detect?: boolean
  demos?: boolean
  webhookKey?: string
}
export async function createApp({ telemetry, dataDir, detect = true, demos = true, webhookKey }: Options) {
  mkdirSync(dataDir, { mode: 0o700, recursive: true })
  const shared = library(dataDir, 'platform')
  const registry = tenants(dataDir, (tenantId, dataDir, admin) =>
    createWorkspace({ telemetry, shared, dataDir, demos: false, tenantId, admin }),
  )
  const platform = createWorkspace({
    telemetry,
    shared,
    dataDir,
    demos,
    webhookKey,
    platform: registry.router,
    platformUsage: registry.tokenReport,
  })
  registry.init(platform)
  if (detect) await platform.gateway.detectLocal()
  const app = express()
  app.disable('x-powered-by')
  app.use('/t/:slug', (req, res, next) => {
    if (!/^\/api(?:\/|$)/i.test(req.path)) return next()
    const id = req.params.slug
    const tenant = id !== 'default' && registry.resolve(id)
    if (!tenant) {
      res.status(404).json({ error: '租户不存在或已停用' })
      return
    }
    tenant.app(req, res, next)
  })
  app.use(platform.app)
  return {
    ...platform,
    app,
    resolveTenant: registry.resolve,
    close() {
      registry.close()
      shared.close()
    },
  }
}
export function createWorkspace({
  telemetry,
  shared,
  dataDir,
  demos = false,
  webhookKey = '',
  tenantId = 'default',
  admin,
  platform,
  platformUsage,
  deliveryTransport,
}: Options & {
  shared: ReturnType<typeof library>
  tenantId?: string
  admin?: Credentials
  platform?: express.Router
  platformUsage?: () => import('../usage.ts').TokensReport
  deliveryTransport?: typeof fetch
}) {
  const auth = createAuth(dataDir, tenantId, admin, (entry) => store.acceptAudit(entry))
  const store = openStore(dataDir, demos, tenantId)
  auth.flushAudit()
  const streams = new Set<() => void>()
  // Each store emits a fresh Changes instance per tick. Share only projections
  // whose visibility is identical. Customers need their own session and voice filters.
  type Frames = { state?: string; tokens?: string }
  const staffFrames = new WeakMap<Changes, Map<string, Frames>>()
  const { state, emit } = store
  const gateway = createGateway({ ...store, dataDir })
  const knowledge = knowledgeService(dataDir, shared, !!platform, store)
  const generate: Generate = async (request) => {
    if (state.settings.budget && usage(state) >= state.settings.budget)
      throw new Error('已达到工作空间设置的模型预算')
    return gateway.generate(request)
  }
  const exploration = createExploration(store, generate)
  const runtime = createRuntime({
    ...store,
    onTaskCommitted: exploration.committed,
    search: knowledge.search,
    externalAnswer: knowledge.externalAnswer,
    promptFilter: knowledge.promptFilter,
    decrypt: gateway.decrypt,
    generate,
  })
  const automation = qualityAutomation(store, knowledge.search)
  const discovery = intentDiscovery(store)
  const challenges = createChallenges(dataDir, tenantId, store, auth.staff, gateway, deliveryTransport)
  const training = createTraining(dataDir, store)
  const sampling = trainingSampling(store, generate, auth)
  const app = express(),
    api = express.Router()
  app.disable('x-powered-by')
  app.use(['/api/client', '/api'], api)
  api.use((req, res, next) => {
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) ||
      (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      res.status(403).json({ error: '仅接受本地同源请求' })
      return
    }
    const directory = /^\/scim\/v2(?:\/|$)/i.test(req.path)
    if (
      ['POST', 'PUT', 'PATCH'].includes(req.method) &&
      !req.is('application/json') &&
      !(directory && req.is('application/scim+json'))
    ) {
      res.status(415).json({ error: '请使用 JSON 请求' })
      return
    }
    res.set('Cache-Control', 'no-store')
    next()
  })
  const sim = createSim(tenantId, store, gateway, runtime, (deviceId, agentId, brief) =>
    startSession({ channel: 'sim', agentId, brief, name: 'SIM · ' + deviceId }, 'sim:' + deviceId),
  )
  const entry = createEntry(dataDir, tenantId, store, newSession, runtime)
  const evidence = evidenceRoutes(
    dataDir,
    tenantId,
    store,
    generate,
    auth.identify,
    knowledge.directory,
    gateway.decrypt,
  )
  const copilot = createCopilot(store, auth, generate)
  api.use('/scim/v2', auth.scim)
  api.use('/evidence/ingest', evidence.ingestRouter)
  api.use('/entry', entry.service)
  api.use(['/challenges', '/copilot'], express.json({ limit: '64kb' }))
  api.use('/training', express.json({ limit: '128kb' }))
  api.post('/copilot/bridge', copilot.bridge)
  api.use(express.json({ limit: '16mb' }))
  api.get('/health', (_req, res) => res.json({ ok: true }))
  api.use('/auth', auth.router)
  api.post('/knowledge/sync', knowledge.sync)
  api.use((req, res, next) => {
    if (req.path === '/webhook' && req.method === 'POST') return next()
    const user = auth.identify(req)
    if (!user) {
      res.status(401).json({ error: '请先登录' })
      return
    }
    res.locals.user = user
    if (!permit(user, req, store.getSession)) {
      res.status(403).json({ error: '没有此操作的权限' })
      return
    }
    next()
  })
  const sampler = createSampler(!!platform, sim.traffic, telemetry)
  store.commitListeners.add(sampler.committed)
  api.get('/performance', (_req, res) =>
    res.set('Cache-Control', 'no-store').json(sampler.read(!!platform && res.locals.user.role === 'admin')),
  )
  api.use((req, res, next) => {
    if (req.path !== '/events') {
      const start = performance.now()
      res.once('finish', () => sampler.http(performance.now() - start))
    }
    next()
  })
  api.use('/exploration', exploration.router)
  api.use('/copilot', copilot.router)
  api.use('/evidence', evidence.router)
  api.use('/sim', sim.router)
  api.use('/entry-settings', entry.settings)
  if (platform) api.use('/tenants', platform)
  else
    api.use('/tenants', (_req, res) => {
      res.status(403).json({ error: '仅平台管理员可以管理租户' })
    })
  api.get('/tasks/:id/result', (req, res) => {
    const task = store.getTask(req.params.id)
    if (!task || !['admin', 'operator'].includes(res.locals.user.role))
      return res.status(404).json({ error: '任务不存在' })
    res.set('Cache-Control', 'no-store').json({ id: task.id, updatedAt: task.updatedAt, result: task.result })
  })
  api.get('/state', (req, res) =>
    res.json(project(state, res.locals.user, undefined, undefined, req.query.view === 'summary')),
  )
  api.get('/usage/tokens', (req, res) => {
    const { scope } = req.query
    if (scope === undefined || scope === 'current') return res.json(store.tokenUsage())
    if (scope !== 'all') return res.status(400).json({ error: '无效的统计范围' })
    if (!platformUsage || res.locals.user.role !== 'admin')
      return res.status(403).json({ error: '仅平台管理员可查看跨租户用量' })
    // A partial cross-tenant report would understate usage silently.
    try {
      return res.json(platformUsage())
    } catch {
      return res.status(503).json({ error: '租户用量暂不可用，请检查各租户数据库后重试' })
    }
  })
  api.get('/sessions/:id/messages/:messageId/attachments/:index', (req, res) => {
    const { id, messageId, index } = req.params
    const session = store.getSession(id)
    const file =
      session && mayUse(res.locals.user, session) && /^[0-2]$/.test(index)
        ? session.messages.find((m) => m.id === messageId)?.attachments?.[Number(index)]
        : undefined
    if (
      !file ||
      !attachmentMime.safeParse(file.mime).success ||
      !file.url.startsWith('data:' + file.mime + ';base64,')
    ) {
      res.status(404).json({ error: '附件不存在' })
      return
    }
    if (!file.mime.startsWith('image/')) res.attachment(file.name || 'attachment')
    res
      .set({
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      })
      .type(file.mime)
      .send(Buffer.from(file.url.slice(file.url.indexOf(',') + 1), 'base64'))
  })
  api.get('/events', (req, res) => {
    const user: User = res.locals.user
    const root =
      (tenantId === 'default' ? '' : '/t/' + tenantId) + (clientRoute(req) ? '/api/client' : '/api')
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    function formatFrame(type: string, data: unknown) {
      return 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'
    }
    function writeRaw(frame: string) {
      if (res.writableEnded || res.destroyed) return
      if (res.writableLength > 2048000) return res.end()
      res.write(frame)
    }
    function write(type: string, data: unknown) {
      writeRaw(formatFrame(type, data))
    }
    function connected() {
      if (res.writableEnded) return false
      const current = auth.identify(req)
      if (current?.id === user.id && current.role === user.role) return true
      write('expired', {})
      res.end()
      return false
    }
    let voice = ''
    function stateFrame(patch?: Changes) {
      const data = project(state, user, patch, root)
      if ('voice' in data) {
        const next = JSON.stringify(data.voice)
        if (patch && !data.sessions.length && next === voice) return
        voice = next
      }
      if (patch && user.role === 'agent' && !data.sessions.length && !data.tasks?.length) return
      return formatFrame(patch ? 'patch' : 'snapshot', data)
    }
    function frames(patch: Changes, tokens: Token[]) {
      const batch: Frames = {}
      if (patch.reset) batch.state = stateFrame()
      else if (patch.reviewed?.length && (user.role === 'admin' || user.role === 'operator'))
        batch.state = stateFrame({ ...patch, sessions: [...new Set([...patch.sessions, ...patch.reviewed])] })
      else if (patch.events.length || patch.config || patch.sessions.length || patch.tasks.length)
        batch.state = stateFrame(patch)
      if (tokens.length) {
        const visible = tokens.filter((t) => mayUse(user, store.getSession(t.sessionId)))
        if (visible.length) batch.tokens = formatFrame('tokens', visible)
      }
      return batch
    }
    const key = user.role + ':' + root
    const send = (patch: Changes, tokens: Token[]) => {
      if (!connected()) return
      let batch: Frames
      if (user.role === 'customer') batch = frames(patch, tokens)
      else {
        let cache = staffFrames.get(patch)
        if (!cache) staffFrames.set(patch, (cache = new Map()))
        batch = cache.get(key) ?? frames(patch, tokens)
        cache.set(key, batch)
      }
      if (batch.state) writeRaw(batch.state)
      if (batch.tokens) writeRaw(batch.tokens)
    }
    writeRaw(stateFrame()!)
    store.listeners.add(send)
    const refreshChallenges = (involved: Set<string>) => {
      if ((user.role !== 'agent' || involved.has(user.id)) && connected()) write('challenges', {})
    }
    if (user.role !== 'customer') challenges.listeners.add(refreshChallenges)
    const timer = setInterval(() => {
      if (connected()) write('heartbeat', {})
    }, 10000)
    const finish = () => {
      unsubscribe()
      clearInterval(timer)
      store.listeners.delete(send)
      challenges.listeners.delete(refreshChallenges)
      streams.delete(finish)
      if (!res.writableEnded) {
        write('expired', {})
        res.end()
      }
    }
    const unsubscribe = auth.onRevoke(user.id, finish)
    streams.add(finish)
    res.on('close', () => {
      unsubscribe()
      clearInterval(timer)
      store.listeners.delete(send)
      challenges.listeners.delete(refreshChallenges)
      streams.delete(finish)
    })
  })
  api.use('/knowledge', knowledge.router)
  api.use('/models', gateway.router)
  api.use('/cards', cardRoutes(store))
  api.use('/challenges', challenges.router)
  api.post('/training/sample', sampling)
  api.post('/training/suggestions', sampling.suggestions)
  api.use('/training', training.router)
  api.use('/quality/automation', automation.router)
  api.use('/quality/discovery', discovery.router)
  api.post('/quality/frequency', async (req, res) => {
    const query = frequencyQuery.parse(req.body)
    const at = Date.now()
    await prepareQuestions(state.sessions, query, at, () => res.destroyed)
    if (res.destroyed) return
    const current = auth.identify(req)
    if (!current || current.id !== res.locals.user.id || !permit(current, req, store.getSession))
      return res.status(403).json({ error: '没有此操作的权限' })
    res.json(frequencyReport(state, query, at))
  })
  api.use(
    '/quality',
    qualityRoutes(store, (x) => parsePolicy(state, x), generate, knowledge.search),
  )
  api.use('/badcases', badCaseRoutes(store, knowledge.search))
  function session(key: string) {
    const s = store.getSession(key)
    check(s, '会话不存在')
    return s
  }
  function newSession(body: unknown, ownerId?: string, reservedId?: string) {
    return startSession(create.parse(body), ownerId, reservedId)
  }
  // Only the authenticated device bridge can create a SIM session.
  function startSession(
    args:
      | z.infer<typeof create>
      | { channel: 'sim'; agentId: string; name: string; brief?: Session['brief']; simulation?: never },
    ownerId?: string,
    reservedId?: string,
  ) {
    check(
      state.agents.some((a) => a.id === args.agentId && a.enabled),
      '请选择可用的智能体',
    )
    if ('brief' in args) checkBrief(state, args.brief)
    let id = reservedId
    if (!id) {
      do {
        id = 'SC-' + randomUUID().slice(0, 8).toUpperCase()
      } while (state.sessions[0]?.id === id || store.hasSession(id))
    }
    const s: Session = {
      ...args,
      ...(args.simulation?.sandbox && { sandboxOrders: structuredClone(state.orders ?? []) }),
      id,
      ownerId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'active',
      name: args.name || '访客 ' + id.slice(-4),
      messages: [],
      intents: [],
    }
    store.startSession(s)
    return s
  }
  api.post('/sessions', (req, res) => {
    const user: User = res.locals.user
    const customer = user.role === 'customer'
    check(
      !Object.hasOwn(req.body ?? {}, 'sandbox') && !(customer && req.body?.simulation?.sandbox !== undefined),
      '请在仿真设置中选择沙盒',
    )
    const args = customer
      ? {
          agentId: state.agents.find((a) => a.enabled)?.id,
          channel: req.body.channel === 'voice' ? 'voice' : 'chat',
          name: user.name,
        }
      : req.body
    const key = clientId.parse(req.body?.clientSessionId)
    const reservedId = key ? 'SC-' + deliveryId(tenantId, user.id, key).slice(0, 20).toUpperCase() : undefined
    if (reservedId && store.hasSession(reservedId)) {
      const prior = store.getSession(reservedId)!
      const spec = create.parse(args)
      if (
        !mayUse(user, prior) ||
        prior.channel !== spec.channel ||
        (!customer &&
          (spec.agentId !== prior.agentId ||
            JSON.stringify(spec.brief) !== JSON.stringify(prior.brief) ||
            (spec.name && prior.name !== spec.name) ||
            JSON.stringify(spec.simulation) !== JSON.stringify(prior.simulation)))
      ) {
        res.status(409).json({ error: '本次会话已创建，新的配置请另建会话' })
        return
      }
      res.status(201).json(projectSession(user, prior))
      return
    }
    const s = newSession(args, customer ? user.id : undefined, reservedId)
    res.status(201).json(projectSession(user, s))
  })
  api.post('/sessions/:id/candidates', (req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json(candidates(state, session(req.params.id), req.body, knowledge.search))
  })
  api.post('/sessions/:id/fork', (req, res) => {
    const source = session(req.params.id)
    const branch = forkSession(state, source, req.body, runtime.sessionTasks(source))
    store.startSession(branch)
    res.status(201).json(projectSession(res.locals.user, branch))
  })
  api.post('/sessions/:id/speech', (req, res) => {
    const s = session(req.params.id)
    check(s.status === 'active' || s.status === 'human', '请先开启会话')
    const { text, partial } = z.strictObject({ text: message, partial: z.boolean() }).parse(req.body)
    res.json(speechDecision(state, s.agentId, text, partial))
  })
  api.post('/sessions/:id/partial', (req, res) => {
    check(session(req.params.id).channel !== 'sim', 'SIM 通话仅接收设备上行语音')
    const intent = runtime.partial(
      req.params.id,
      message.parse(req.body.text),
      recognitionInput.parse(req.body.recognition),
    )
    res.json(res.locals.user.role === 'customer' ? { ok: true } : { intent })
  })
  api.post('/sessions/:id/messages', async (req, res) => {
    check(
      req.body?.sandbox === undefined && req.body?.simulation === undefined,
      '执行方式在创建会话时确定，请另建会话',
    )
    const s = session(req.params.id)
    const { text, attachments, clientMessageId, recognition } = input.parse(req.body)
    const user: User = res.locals.user
    const receipt = clientMessageId
      ? { clientMessageId, id: deliveryId(tenantId, s.id, user.id, clientMessageId) }
      : undefined
    // Check the receipt before checking live status. The first attempt can
    // itself have transferred the conversation to a human or closed it.
    const prior = receipt && s.messages.findLast((m) => m.id === receipt.id)
    if (prior) {
      if (
        prior.text !== text ||
        (prior.attachments?.length ?? 0) !== attachments.length ||
        attachments.some((file, i) => {
          const sent = prior.attachments?.[i]
          return !sent || sent.name !== file.name || sent.mime !== file.mime || sent.url !== file.url
        })
      ) {
        res.status(409).json({ error: '消息编号已使用，请确认内容后再发送' })
        return
      }
      res.json({ ok: true, duplicate: true })
      return
    }
    if (req.body.expectedStatus !== undefined && req.body.expectedStatus !== s.status) {
      res.status(409).json({ error: '会话状态已变化，请核对发送身份后重试' })
      return
    }
    if (s.channel === 'sim') {
      check(
        s.status === 'human' && user.role !== 'customer' && req.body.role !== 'user' && !attachments.length,
        'SIM 通话仅支持接管后发送坐席文字回复',
      )
    }
    check(text || attachments.length, '请输入消息')
    if (user.role === 'agent') check(s.status === 'human', '请先接管会话')
    if (s.status === 'human') {
      const role =
        user.role === 'customer' || (user.role !== 'agent' && req.body.role === 'user') ? 'user' : 'operator'
      const sentId = receipt?.id ?? randomUUID()
      const turnId = role === 'user' ? sentId : s.messages.findLast((m) => m.role === 'user')?.id
      store.commitSession(
        s,
        () => {
          const received = Date.now()
          s.messages.push({
            ...receipt,
            id: sentId,
            turnId,
            role,
            ...(role === 'user' && {
              caseInfo: { orchestration: { reason: 'human' as const, at: received } },
            }),
            createdAt: received,
            text,
            attachments,
          })
          if (role === 'user') s.unread = (s.unread || 0) + 1
          s.updatedAt = Date.now()
          emit('message.' + role, s.id, { sender: user.name, messageId: sentId, turnId })
        },
        sentId,
      )
    } else
      await runtime.send(
        s.id,
        text,
        attachments,
        receipt,
        undefined,
        undefined,
        recognition,
        user.role === 'customer' ? user.id : undefined,
      )
    res.json({ ok: true })
  })
  api.post('/sessions/:id/:action', (req, res) => {
    const s = session(req.params.id),
      act = req.params.action
    if (act === 'read') {
      store.commitSession(s, () => {
        s.unread = 0
        emit('session.read', s.id)
      })
      res.json({ ok: true })
      return
    }
    check(s.status !== 'ended', '会话已结束')
    if (s.channel === 'sim' && act === 'takeover')
      check(sim.canTakeover(), '人工接管前请启用语音识别和合成模型')
    const stopMedia =
      s.channel === 'sim' && (act === 'interrupt' || (act === 'takeover' && s.status !== 'human'))
    if (act === 'interrupt') runtime.interrupt(s.id)
    else {
      const actions = { pause: 'paused', resume: 'active', takeover: 'human', end: 'ended' } as const
      check(Object.hasOwn(actions, act), '不支持此操作')
      if (act === 'resume')
        check(
          state.agents.some((x) => x.enabled && x.id === s.agentId),
          '智能体已停用',
        )
      const transition = () => {
        s.status = actions[act as keyof typeof actions]
        s.updatedAt = Date.now()
        emit('session.' + act, s.id, { operator: res.locals.user.name })
      }
      if (act === 'resume') store.commitSession(s, transition)
      else
        runtime.interrupt(
          s.id,
          transition,
          act === 'takeover' ? 'takeover' : act === 'pause' ? 'pause' : 'end',
        )
    }
    // Stop only after commit. A failed or repeated takeover must not silence the current speaker.
    if (stopMedia) sim.interrupt(s.id)
    res.json({ ok: true })
  })
  api.post('/tasks/:id/:action', (req, res) => {
    const action = z
      .enum(['approve', 'cancel', 'retry', 'pause', 'resume', 'receipt', 'accept', 'reject'])
      .parse(req.params.action)
    const operator = res.locals.user.name
    if (action === 'receipt') {
      if (!runtime.reportReceipt({ id: req.params.id, operator }, actionReceipt.parse(req.body)))
        return void res.status(404).json({ error: '未找到任务' })
    } else {
      const decision =
        action === 'accept' || action === 'reject' ? receiptDecision.parse(req.body) : undefined
      runtime.task(req.params.id, action, operator, decision)
    }
    res.json({ ok: true })
  })
  api.post('/webhook', async (req, res) => {
    const expected = Buffer.from('Bearer ' + webhookKey),
      actual = Buffer.from(req.get('authorization') || '')
    if (!webhookKey || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      res.status(403).json({ error: '未启用或未授权' })
      return
    }
    check(
      req.body?.sandbox === undefined && req.body?.simulation?.sandbox === undefined,
      'Webhook 不支持沙盒，请在仿真中测试',
    )
    check(!req.body.sessionId || req.body.brief === undefined, '会话背景只允许在创建时设置')
    const text = message.min(1).parse(req.body.text)
    const s = req.body.sessionId
      ? session(id.parse(req.body.sessionId))
      : newSession({ ...req.body, channel: 'webhook' })
    check(s.channel === 'webhook' && !s.simulation?.sandbox && !isEntry(s), '通道不匹配')
    // Another request can interrupt this one and finish before send resumes.
    // A provisional intent can also be replaced in place by the final input.
    const turnId = randomUUID()
    await runtime.send(s.id, text, [], { id: turnId })
    const input = s.messages.findLast((m) => m.id === turnId)
    res.json({
      sessionId: s.id,
      reply: input?.caseInfo?.interrupted
        ? undefined
        : s.messages.findLast((m) => m.role === 'assistant' && m.turnId === turnId)?.text,
      intent: s.intents.findLast((intent) => intent.messageId === turnId),
    })
  })
  api.use(configuration(store, gateway, knowledge.search, entry.bound))
  api.use((_req, res) => res.status(404).json({ error: '接口不存在' }))
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error?.type === 'entity.too.large' && /^\/training(?:\/|$)/i.test(_req.path)) {
      res.status(413).json({ error: '训练请求过大，请缩小范围后重试' })
      return
    }
    const msg =
      error instanceof z.ZodError
        ? '请检查输入字段 ' + error.issues[0].path.join('.')
        : error instanceof SyntaxError
          ? 'JSON 格式不正确'
          : error instanceof Error
            ? error.message
            : '操作失败'
    res.status(error instanceof ReceiptConflict ? 409 : 400).json({ error: msg.slice(0, 300) })
  }
  api.use(errors)
  return {
    app,
    auth,
    store,
    gateway,
    sim,
    close() {
      sim.close()
      store.commitListeners.delete(sampler.committed)
      sampler.close()
      exploration.close()
      copilot.close()
      evidence.close()
      entry.close()
      challenges.close()
      sampling.close()
      training.close()
      automation.close()
      discovery.close()
      for (const end of streams) end()
      runtime.close()
      knowledge.close()
      store.close()
      auth.close()
    },
  }
}
