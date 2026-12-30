import { createSampler, type Exporter } from './performance.ts'
import { briefSchema, checkBrief } from './brief.ts'
import { candidates } from './candidates.ts'
import { createSim } from './sim.ts'
import {
  inspectPlan,
  unverifiedAuthorization,
  withdrawnApplication,
  withdrawnAuthorization,
} from './taskPlan.ts'
import { workspaceLifetime, WorkspaceInUse } from './workspaceLifetime.ts'
import { taskChoice } from './withdrawalChoice.ts'
import { replayRequests } from './replayRequest.ts'
import type { LayoutStore } from './dashboard.ts'
import { isSqliteBusy } from './sqliteError.ts'
import { regressionRoutes } from './regression.ts'
import { evidenceRoutes } from './evidence.ts'
import { createExploration } from './exploration.ts'
import { createRaceRoutes } from './raceRoutes.ts'
import { createLeaderboardRoutes } from './tau2/leaderboardRoutes.ts'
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
import { createAuth, type User } from './auth.ts'
import { mayUse, permit, project, projectSession } from './access.ts'
import { guestPlayback } from './guestSignals.ts'
import { planningRoutes } from './planningRoutes.ts'
import { workspaceEvents } from './workspaceEvents.ts'
import { openStore } from './store.ts'
import { createRuntime } from './runtime.ts'
import { forkSession } from './sessionFork.ts'
import { resumeAssistant } from './turnResume.ts'
import { actionReceipt, receiptDecision, reconciliation, ReceiptConflict } from './tasks.ts'
import { speechDecision } from './speechDecision.ts'
import { interruptionFor } from '../speech.ts'
import {
  alreadyHandled,
  callAction,
  finishPhone,
  phoneConfig,
  samePhone,
  settleRinging,
  startPhone,
} from './phone.ts'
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
const speechTarget = z.object({
  turnId: id.nullable().optional(),
  clientMessageId: clientId,
  speechId: clientId,
})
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
  phone: phoneConfig.optional(),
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
  layouts?: (tenant: string) => LayoutStore
}
type Lifetime = ReturnType<typeof workspaceLifetime>
export async function createApp(options: Options) {
  const resources = workspaceLifetime()
  try {
    return await startApp(options, resources)
  } catch (error) {
    resources.close()
    throw error
  }
}
async function startApp(
  { telemetry, dataDir, detect = true, demos = true, webhookKey, layouts }: Options,
  { keep, close }: Lifetime,
) {
  mkdirSync(dataDir, { mode: 0o700, recursive: true })
  const shared = keep(library(dataDir, 'platform'))
  const registry = keep(
    tenants(dataDir, (tenantId, dataDir, admin) =>
      createWorkspace({ telemetry, shared, dataDir, demos: false, tenantId, admin, layouts }),
    ),
  )
  const platform = createWorkspace({
    telemetry,
    shared,
    dataDir,
    demos,
    webhookKey,
    layouts,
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
    close,
  }
}
type WorkspaceOptions = Options & {
  shared: ReturnType<typeof library>
  tenantId?: string
  admin?: Credentials
  platform?: express.Router
  platformUsage?: () => import('../usage.ts').TokensReport
  deliveryTransport?: typeof fetch
}
export function createWorkspace(options: WorkspaceOptions) {
  const resources = workspaceLifetime()
  try {
    return startWorkspace(options, resources)
  } catch (error) {
    resources.close()
    throw error
  }
}

function startWorkspace(
  {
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
    layouts,
  }: WorkspaceOptions,
  { keep, close }: Lifetime,
) {
  const store = keep(openStore(dataDir, demos, tenantId))
  const auth = keep(
    createAuth(dataDir, tenantId, admin, (entry) => store.acceptAudit(entry), layouts?.(tenantId)),
  )
  auth.flushAudit()
  const { state, emit, commitConfig } = store
  const guestMicrophones = new Map<string, () => void>()
  const gateway = createGateway({ ...store, dataDir })
  const knowledge = keep(knowledgeService(dataDir, shared, !!platform, store))
  const generate: Generate = async (request) => {
    if (state.settings.budget && usage(state) >= state.settings.budget)
      throw new Error('已达到工作空间设置的模型预算')
    return gateway.generate(request)
  }
  const race = keep(createRaceRoutes({ state, generate, emit, commitConfig, dataDir }))
  const leaderboard = keep(createLeaderboardRoutes({ state, commitConfig, emit }))
  const exploration = keep(createExploration(store, generate, knowledge.search))
  const runtime = keep(
    createRuntime({
      ...store,
      onTaskCommitted: exploration.committed,
      search: knowledge.search,
      externalAnswer: knowledge.externalAnswer,
      promptFilter: knowledge.promptFilter,
      decrypt: gateway.decrypt,
      generate,
    }),
  )
  const automation = keep(qualityAutomation(store, knowledge.search))
  const discovery = keep(intentDiscovery(store))
  const challenges = keep(createChallenges(dataDir, tenantId, store, auth.staff, gateway, deliveryTransport))
  const training = keep(createTraining(dataDir, store))
  const sampling = keep(trainingSampling(store, generate, auth))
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
  const sim = keep(
    createSim(tenantId, store, gateway, runtime, (deviceId, agentId, brief) =>
      startSession({ channel: 'sim', agentId, brief, name: 'SIM · ' + deviceId }, 'sim:' + deviceId),
    ),
  )
  const entry = keep(createEntry(dataDir, tenantId, store, newSession, runtime))
  const evidence = keep(
    evidenceRoutes(dataDir, tenantId, store, generate, auth.identify, knowledge.directory, gateway.decrypt),
  )
  const copilot = keep(createCopilot(store, auth, generate))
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
  keep({
    close() {
      store.commitListeners.delete(sampler.committed)
      sampler.close()
    },
  })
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
  api.use('/race', race.router)
  api.use('/tau2', leaderboard.router)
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
  const streams = keep(workspaceEvents(tenantId, store, auth, challenges.listeners))
  api.get('/events', streams.subscribe)
  api.use('/knowledge', knowledge.router)
  api.use('/models', gateway.router)
  api.use(
    '/planners',
    planningRoutes(store, {
      key: (user, request) => 'PLAN-' + deliveryId(tenantId, user, request),
      start: (profile, id, requestId) =>
        startSession(
          {
            channel: 'chat',
            name: '规划试跑 · ' + profile.name,
            agentId: profile.agentId,
            plannerTest: { id: profile.id, version: profile.version, requestId },
          },
          undefined,
          id,
        ),
      send: (id, text) => runtime.send(id, text),
    }),
  )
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
    spec:
      | (z.infer<typeof create> & { plannerTest?: Session['plannerTest'] })
      | {
          channel: 'sim'
          phone?: never
          agentId: string
          name: string
          brief?: Session['brief']
          simulation?: never
        },
    ownerId?: string,
    reservedId?: string,
  ) {
    const { phone, ...args } = spec
    check(!phone || args.channel === 'phone', '仅电话仿真支持通话方向')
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
    const now = Date.now()
    const s: Session = {
      ...args,
      // A planner trial reads the live, authorized sources. Mark it as
      // non-production for reporting without substituting simulated results.
      ...('plannerTest' in args && args.plannerTest && { sandbox: true }),
      ...(args.channel === 'phone' && { phone: startPhone(state.sessions, phone, now) }),
      ...(args.simulation?.sandbox && { sandboxOrders: structuredClone(state.orders ?? []) }),
      id,
      ownerId,
      createdAt: now,
      updatedAt: now,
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
      !customer || (req.body?.channel !== 'phone' && req.body?.phone === undefined),
      '访客端不支持电话仿真',
    )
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
        !samePhone(prior, spec.phone) ||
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
  api.post('/sessions/:id/:action', (req, res, next) => {
    const { id, action } = req.params
    if (
      store.getSession(id)?.plannerTest &&
      action !== 'read' &&
      (action !== 'interrupt' || res.locals.user.role !== 'admin')
    )
      return res.status(403).json({ error: '独立试跑只允许查看或由管理员中断。' })
    next()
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
  api.post('/sessions/:id/call', (req, res) => {
    const s = session(req.params.id)
    const { action } = callAction.parse(req.body)
    if (!alreadyHandled(s, action)) {
      const agent = state.agents.find((a) => a.id === s.agentId)
      check(action !== 'answer' || agent?.enabled, '智能体已停用')
      store.commitSession(s, () => settleRinging(s, action, agent?.name ?? '', emit))
    }
    res.json({ ok: true })
  })
  api.post('/sessions/:id/playback', (req, res) => {
    const s = session(req.params.id)
    const user: User = res.locals.user
    if (user.role !== 'customer' || user.id !== s.ownerId || !['chat', 'voice'].includes(s.channel))
      return res.status(403).json({ error: '没有此操作的权限' })
    const data = guestPlayback(s, state.events, req.body)
    if (data) store.recordSpeech(s, 'voice.playback', data)
    res.json({ ok: true })
  })
  api.post('/sessions/:id/speech', (req, res) => {
    const s = session(req.params.id)
    check(s.phone?.phase !== 'ringing', '请先模拟客户接听')
    check(s.status === 'active' || s.status === 'human', '请先开启会话')
    const { text, partial } = z.strictObject({ text: message, partial: z.boolean() }).parse(req.body)
    res.json(speechDecision(state, s.agentId, text, partial, interruptionFor(state.interruption, s.phone)))
  })
  // A late ASR or stop request must not cut off the following answer. Older
  // clients omit the target. An explicit null only stops local playback.
  function staleSpeech(s: Session, body: unknown, user: User, kind: 'partial' | 'interrupt') {
    const target = speechTarget.parse(body ?? {})
    let expected = s.pendingReply?.turnId
    if (kind === 'partial') {
      // speechId identifies the incoming utterance. Its final may have reached
      // /messages first, even when there was no answer to interrupt.
      if (target.speechId) {
        const receipt = deliveryId(tenantId, s.id, user.id, target.speechId)
        if (s.messages.findLast((m) => m.id === receipt)) return true
      }
      // turnId targets the *previous* answer. /interrupt can finish before
      // this preview. Backchannels leave the generating answer unchanged.
      if (!expected && (target.turnId || target.clientMessageId))
        expected = s.messages.findLast((m) => m.role === 'user' && !m.caseInfo?.backchannel)?.id
    }
    if (target.clientMessageId && deliveryId(tenantId, s.id, user.id, target.clientMessageId) !== expected)
      return true
    return target.turnId !== undefined && (target.turnId ?? undefined) !== expected
  }
  api.post('/sessions/:id/partial', (req, res) => {
    const s = session(req.params.id)
    check(s.channel !== 'sim', 'SIM 通话仅接收设备上行语音')
    if (staleSpeech(s, req.body, res.locals.user, 'partial'))
      return void res.json({ ok: true, ignored: true })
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
      if (role === 'user' && runtime.phoneReply(s, text, attachments, receipt))
        return void res.json({ ok: true })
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
              caseInfo: {
                humanOnly: true as const,
                orchestration: { reason: 'human' as const, at: received },
              },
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
    if (act !== 'end') {
      check(s.phone?.phase !== 'ringing', '请先模拟客户接听')
      check(s.phone?.phase !== 'confirming' || act === 'interrupt', '请先确认客户方便通话')
    }
    if (act === 'interrupt') {
      if (staleSpeech(s, req.body, res.locals.user, 'interrupt'))
        return void res.json({ ok: true, ignored: true })
      runtime.interrupt(s.id)
    } else {
      const actions = { pause: 'paused', resume: 'active', takeover: 'human', end: 'ended' } as const
      check(Object.hasOwn(actions, act), '不支持此操作')
      if (act === 'resume')
        check(
          state.agents.some((x) => x.enabled && x.id === s.agentId),
          '智能体已停用',
        )
      const transition = () => {
        if (act === 'end') finishPhone(s, emit)
        // A pause between human service and resume must preserve the
        // boundary. A pause of AI service alone leaves its open slots intact.
        if (act === 'pause' && s.status === 'human') s.awaitingAiTurn = true
        if (act === 'resume' && (s.status === 'human' || s.awaitingAiTurn)) resumeAssistant(s)
        s.status = actions[act as keyof typeof actions]
        s.updatedAt = Date.now()
        emit('session.' + act, s.id, { operator: res.locals.user.name })
      }
      if (act === 'resume') {
        const related =
          s.status === 'human' || s.awaitingAiTurn ? s.intents.filter((i) => i.status === 'missing') : []
        store.commitSession(s, transition, undefined, undefined, related)
      } else if (s.phone && act === 'end' && !s.pendingReply && s.intents.at(-1)?.status !== 'provisional')
        store.commitSession(s, transition)
      else
        runtime.interrupt(
          s.id,
          transition,
          act === 'takeover' ? 'takeover' : act === 'pause' ? 'pause' : 'end',
        )
    }
    // Stop only after commit. A failed or repeated takeover must not silence the current speaker.
    if (stopMedia) sim.interrupt(s.id)
    // State listeners are batched. A rapid takeover and resume must revoke
    // the old real-time input even if both appear in the same UI patch.
    if (act !== 'interrupt') guestMicrophones.get(s.id)?.()
    res.json({ ok: true })
  })
  api.get('/tasks/:id/fee-quote', (req, res) => {
    const job = state.tasks.find((t) => t.id === req.params.id)
    const s = job && store.getSession(job.sessionId)
    const intent = s?.intents.find((i) => i.id === job?.intentId)
    const review =
      job &&
      s &&
      intent &&
      (intent.feeQuote || job.status === 'waiting_approval') &&
      inspectPlan(state, s, intent, job, knowledge.search)
    const quote = typeof review === 'object' ? review.quote : undefined
    res.set('Cache-Control', 'no-store').json({
      valid: !!quote,
      reason:
        review === withdrawnApplication
          ? 'application'
          : review === withdrawnAuthorization
            ? 'withdrawn'
            : review === unverifiedAuthorization
              ? 'unverified'
              : undefined,
      checkedAt: Date.now(),
      ref: quote?.ref,
      expiresAt: quote?.expiresAt,
    })
  })
  api.get('/tasks/:id/decisions', (req, res) => {
    const task = store.getTask(req.params.id)
    if (!task) return res.status(404).json({ error: '未找到任务' })
    res.json({ decisions: store.listDecisions(task.id) })
  })
  api.post('/tasks/:id/:action', (req, res) => {
    const action = z
      .enum(['approve', 'cancel', 'retry', 'pause', 'resume', 'receipt', 'accept', 'reject', 'reconcile'])
      .parse(req.params.action)
    const operator = res.locals.user.name
    const operatorId = res.locals.user.id as string | undefined
    if (action === 'reconcile')
      runtime.reconcile(req.params.id, operator, reconciliation.parse(req.body), operatorId)
    else if (action === 'receipt') {
      if (!runtime.reportReceipt({ id: req.params.id, operator, operatorId }, actionReceipt.parse(req.body)))
        return void res.status(404).json({ error: '未找到任务' })
    } else {
      let reviewedWithdrawal: string | undefined
      // An unresolved imported answer may already identify the request.
      // Old clients cannot acknowledge a warning they have never seen.
      if (['approve', 'retry', 'resume', 'cancel'].includes(action)) {
        const expected = z.string().min(1).max(512).nullable().optional().parse(req.body?.withdrawalChoiceId)
        const job = store.getTask(req.params.id)
        const s = job && store.getSession(job.sessionId)
        const choice = job && s && taskChoice(s, job)
        const currentVersion = choice?.withdrawalChoiceVersion ?? null
        // Machine-readable recovery fields. Legacy clients ignore them and
        // keep showing the human-readable error; new clients can use the
        // stable code and current version to resync without guessing.
        const reject = (error: string, errorCode: string) =>
          res.status(409).json({ error, errorCode, currentVersion })
        if (action !== 'cancel' && expected === undefined && choice?.withdrawalChoice?.human)
          return void reject(
            '人工接待期间客户提出了撤回，请核对最新会话后再操作。',
            'withdrawal_human_pending',
          )
        if (action !== 'cancel' && expected === undefined && choice?.withdrawalChoice?.unrecognized)
          return void reject('历史撤回回复尚未核实，请刷新任务并核对客户原话。', 'withdrawal_unrecognized')
        // Keeping a disputed application cannot silently restore a grant.
        // Only a fresh approval can bind this version to the next dispatch.
        const retained = action === 'approve' && choice?.withdrawalChoiceVersion?.startsWith('retained:')
        if (retained && expected === undefined)
          return void reject('客户已确认保留申请，请刷新任务并核对后重新审批。', 'withdrawal_retained')
        if (expected !== undefined && job && s && (choice?.withdrawalChoiceVersion ?? null) !== expected)
          return void reject('撤回确认状态已变化，请重新核对申请。', 'withdrawal_stale')
        if (
          expected &&
          (retained || choice?.withdrawalChoice?.human || choice?.withdrawalChoice?.unrecognized)
        )
          reviewedWithdrawal = expected
      }
      const decision =
        action === 'accept' || action === 'reject' ? receiptDecision.parse(req.body) : undefined
      runtime.task(req.params.id, action, operator, decision, reviewedWithdrawal, operatorId)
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
  api.use('/evaluations', regressionRoutes(store, evidence, auth.sessionGuard, knowledge.replayRead))
  api.use(
    configuration(
      store,
      gateway,
      replayRequests(store.state, auth.sessionGuard, knowledge.replayRead),
      knowledge.search,
      entry.bound,
    ),
  )
  api.use((_req, res) => res.status(404).json({ error: '接口不存在' }))
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    // Locks may also be raised by the initial login lookup or by the
    // synchronous configuration commit, outside the replay handler.
    if (error instanceof WorkspaceInUse) {
      res.status(409).json({ error: error.message })
      return
    }
    if (isSqliteBusy(error)) {
      res.status(409).json({ error: '数据正在更新，请稍后重试。' })
      return
    }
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
    guestVoice: {
      microphones: guestMicrophones,
      send: runtime.send,
      guideVoice: runtime.guideVoice,
      generate,
      receipt(sessionId: string, customerId: string, clientMessageId: string) {
        return { id: deliveryId(tenantId, sessionId, customerId, clientMessageId), clientMessageId }
      },
    },
    sim,
    close,
  }
}
