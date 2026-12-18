import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { commitPrivateFile } from './privateFile.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import express, { type Request } from 'express'
import { z } from 'zod'
import { createEntryProtocols } from './entryProtocols.ts'
import { clientRoute } from './auth.ts'
import { actionReceipt, ReceiptConflict } from './tasks.ts'
import type { openStore } from './store.ts'
import type { createRuntime } from './runtime.ts'
import type { Session } from '../shared.ts'

const record = z
  .object({
    agentId: z.string().max(128),
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    updatedAt: z.number().int().positive().optional(),
  })
  .strict()
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('rotate'), agentId: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('disable') }).strict(),
])
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const scope = (tenant: string, digest: string) => 'entry:' + hash(tenant + '|' + digest).slice(0, 32)
const reject = (status: number): never => {
  throw Object.assign(new Error('请求未完成'), { status })
}
export const isEntry = (s: Session) => typeof s.ownerId === 'string' && s.ownerId.startsWith('entry:')
const limits = { concurrent: 4, perMinute: 60, sessions: 1000, turns: 20000 }
type Input = { text: string; requestId?: string; sessionId?: string }
type Open = (body: unknown, ownerId?: string, reservedId?: string) => Session

export function createEntry(
  dir: string,
  tenant: string,
  store: ReturnType<typeof openStore>,
  open: Open,
  runtime: ReturnType<typeof createRuntime>,
) {
  // A single, replaceable binding per tenant. Neither the bearer nor its
  // verifier enters the workspace snapshot, event stream or version archive.
  const file = join(dir, 'entry.json')
  let binding: z.infer<typeof record> = existsSync(file)
    ? record.parse(JSON.parse(readFileSync(file, 'utf8')))
    : { agentId: '' }
  const { state } = store
  let sessions = 0,
    turns = 0
  for (const s of state.sessions)
    if (isEntry(s)) {
      sessions++
      turns += s.messages.filter((m) => m.role === 'user').length
    }
  const prefix = tenant === 'default' ? '' : '/t/' + tenant
  const url = (req: Request) => 'http://127.0.0.1:' + req.socket.localPort + prefix + '/api/entry'
  const view = (req: Request) => ({
    enabled: !!binding.digest,
    agentId: binding.agentId,
    updatedAt: binding.updatedAt,
    baseUrl: url(req),
    limits,
    usage: { sessions, turns },
  })
  const settings = express.Router()
  settings.get('/', (req, res) => res.json(view(req)))
  settings.post('/', (req, res) => {
    const input = action.parse(req.body)
    const agentId = input.action === 'rotate' ? input.agentId : ''
    if (agentId && !state.agents.some((a) => a.enabled && a.id === agentId)) {
      res.status(400).json({ error: '请选择可用的智能体' })
      return
    }
    const key = agentId ? 'sc_' + randomBytes(32).toString('base64url') : undefined
    const next = { agentId, digest: key && hash(key), updatedAt: Date.now() }
    commitPrivateFile(file, next, () =>
      store.commitConfig(() => {
        store.emit('config.entry.' + input.action, '', { operator: res.locals.user.name, agentId })
      }),
    )
    binding = next
    res.json({ ...view(req), key })
  })
  const active = new Set<string>()
  let credits = limits.perMinute,
    last = performance.now(),
    closed = false
  function admit() {
    const now = performance.now()
    credits = Math.min(limits.perMinute, credits + ((now - last) * limits.perMinute) / 60000)
    last = now
    if (credits < 1 || active.size >= limits.concurrent) reject(429)
    credits--
  }
  async function ask(link: typeof binding, { text, sessionId, requestId }: Input) {
    if (closed || binding !== link || !link.digest) return reject(403)
    text = text.trim()
    if (!text || text.length > 12000 || (requestId !== undefined && !/^[^\s\p{Cc}]{1,128}$/u.test(requestId)))
      return reject(400)
    // Namespace session IDs and message receipts by key generation. A rotated
    // credential cannot attach to earlier, employee or webhook conversations.
    const owner = scope(tenant, link.digest)
    const request = requestId ?? randomUUID()
    const sid =
      sessionId ??
      'SC-' +
        hash(owner + '|' + request)
          .slice(0, 32)
          .toUpperCase()
    if (active.has(sid)) return reject(409)
    const prior = store.getSession(sid)
    if (
      (sessionId && !prior) ||
      (prior && (prior.ownerId !== owner || prior.channel !== 'webhook' || prior.agentId !== link.agentId))
    )
      return reject(404)
    const id = hash(owner + '|' + sid + '|' + request).slice(0, 32)
    const message = prior?.messages.find((m) => m.id === id && m.role === 'user')
    const answer = (s: Session) => ({
      sessionId: s.id,
      reply:
        s.messages.find((m) => m.role === 'assistant' && m.turnId === id && !m.streaming && !m.interrupted)
          ?.text ?? '',
    })
    if (message) {
      if (message.text !== text || prior!.pendingReply?.turnId === id) return reject(409)
      return answer(prior!)
    }
    if (prior && (prior.status !== 'active' || prior.pendingReply)) return reject(409)
    if ((!prior && sessions >= limits.sessions) || turns >= limits.turns) return reject(429)
    admit()
    active.add(sid)
    try {
      const live =
        prior ??
        open({ agentId: link.agentId, channel: 'webhook', name: '外部接入 · ' + sid.slice(-6) }, owner, sid)
      if (!prior) sessions++
      turns++
      await runtime.send(live.id, text, [], { id })
      if (closed || binding !== link) return reject(403)
      return answer(live)
    } finally {
      active.delete(sid)
    }
  }
  const service = express.Router()
  const authorized = (req: Request) => {
    const auth = req.get('authorization') || ''
    return (
      !closed &&
      !clientRoute(req) &&
      binding.digest &&
      /^Bearer sc_[\w-]{43}$/i.test(auth) &&
      timingSafeEqual(Buffer.from(hash(auth.slice(7))), Buffer.from(binding.digest))
    )
  }
  service.use((req, res, next) => {
    if (!authorized(req))
      return void res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: '未启用或未授权' })
    next()
  })
  service.use(express.json({ limit: '64kb' }))
  // Late approvals and replies after handoff are delivered on the original
  // session. Do not expose task inputs, model details, attachments or traces.
  function ownedSession(req: Request, id: string) {
    const session = store.getSession(id)
    if (
      !authorized(req) ||
      !session ||
      session.ownerId !== scope(tenant, binding.digest!) ||
      session.channel !== 'webhook' ||
      session.agentId !== binding.agentId
    )
      return
    return session
  }
  const report = actionReceipt.extend({
    turnId: z.string().min(1).max(128),
    capabilityId: z.string().min(1).max(128),
  })
  service.post('/sessions/:id/actions', (req, res) => {
    const session = ownedSession(req, req.params.id)
    if (!session) return void res.status(404).json({ error: '会话不存在或无权查看' })
    const { turnId, capabilityId, ...receipt } = report.parse(req.body)
    admit()
    if (!runtime.reportReceipt({ session, turnId, capabilityId }, receipt))
      return void res.status(404).json({ error: '未找到对应操作' })
    res.json({ ok: true })
  })
  service.get('/sessions/:id/messages', (req, res) => {
    const session = ownedSession(req, req.params.id)
    if (!session) return void res.status(404).json({ error: '会话不存在或无权查看' })
    const after = req.query.after
    let i = after === undefined ? 0 : session.messages.findIndex((m) => m.id === after) + 1
    if (after !== undefined && i === 0) return void res.status(400).json({ error: '无效的消息位置' })
    const messages = []
    while (i < session.messages.length && messages.length < 20) {
      const { id, role, text, createdAt, turnId, streaming, interrupted } = session.messages[i]
      if (streaming) break
      i++
      if (role === 'system' && (!turnId || text.startsWith('模型调用失败'))) continue
      messages.push({ id, role, text, createdAt, turnId, ...(interrupted && { interrupted: true }) })
    }
    res.json({ sessionId: session.id, status: session.status, messages, after: messages.at(-1)?.id ?? after })
  })
  let cache: { link: typeof binding; name: string; baseUrl: string; router: express.Router } | undefined
  service.use((req, res, next) => {
    if (!authorized(req)) return void res.sendStatus(401)
    const agent = state.agents.find((a) => a.id === binding.agentId && a.enabled)
    if (!agent) return void res.status(503).json({ error: '智能体不可用' })
    const baseUrl = url(req)
    const link = binding
    if (!cache || cache.link !== link || cache.name !== agent.name || cache.baseUrl !== baseUrl) {
      const router = createEntryProtocols({
        name: agent.name,
        model: agent.id,
        baseUrl,
        ask: (input) => ask(link, input),
      })
      cache = { link, name: agent.name, baseUrl, router }
    }
    cache.router(req, res, next)
  })
  service.use((_req, res) => res.sendStatus(404))
  const error: express.ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof ReceiptConflict) return void res.status(409).json({ error: err.message })
    if (err?.status === 429) return void res.status(429).json({ error: '请求过于频繁' })
    res.status(err?.status === 413 ? 413 : 400).json({ error: '请求格式或大小不符合要求' })
  }
  service.use(error)
  return {
    service,
    settings,
    bound: () => (binding.digest ? binding.agentId : undefined),
    close: () => {
      closed = true
      cache = undefined
    },
  }
}
