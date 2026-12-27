/**
 * Real local ServiceCat integration client for the τ²-bench adapter.
 *
 * This boots the production ServiceCat app through the real `createApp` entry
 * with an isolated temporary `dataDir` (no cloud model, `detect: false`,
 * `demos: false`) and drives it over a loopback HTTP transport — the same
 * express routing, auth guard, runtime, rule matcher, task journal, approval
 * and receipt contract used in production.
 *
 * Nothing here projects an in-memory object as a ServiceCat record: every
 * session, message, intent, task and decision is read back from the live
 * workspace State over the real HTTP API.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createApp } from '../../server/app.ts'
import type { Evaluation, Message, Session, Task } from '../../shared.ts'

export interface TaskDecision {
  id: string
  action: string
  actorName: string
  outcome: string
  capabilityId?: string
  at?: number
}

export interface RegressionRow {
  id: string
  text: string
  expected: string
}

export interface RegressionSelection {
  agentId: string
  source: { kind: 'turn'; sessionId: string }
  rows: RegressionRow[]
}

export interface CollectResult {
  ids: string[]
  added: number
  skipped: number
}

export interface CompareRow {
  id: string
  source: string
  agentId: string
  sessionId?: string
  messageId?: string
  expected: string
  text: string
  live: { actual: string; passed: boolean; status: string }
}

export interface OpenOptions {
  /** Reuse an existing workspace directory instead of a fresh temp dir. */
  dataDir?: string
  /** Reuse a known admin password when reopening an existing workspace. */
  password?: string
  /** Keep the workspace directory on close (persistence tests). */
  keepDataDir?: boolean
}

export interface ServiceCatHandle {
  base: string
  /** Workspace directory in use. */
  dataDir: string
  /** Admin password used for this boot (needed to reopen the same workspace). */
  adminPassword: string
  close(): Promise<void>
  /** Re-read the live projected State over HTTP and cache it. */
  refresh(): Promise<Record<string, unknown>>
  /** Cached projected State. */
  snapshot(): Record<string, any>
  agents(): { id: string; enabled: boolean }[]
  createSession(agentId: string, channel?: string): Promise<Session>
  sendMessage(sid: string, text: string, clientMessageId?: string): Promise<Message>
  session(sid: string): Session | undefined
  intentsFor(sid: string): Session['intents']
  tasksFor(sid: string): Task[]
  decisions(taskId: string): Promise<TaskDecision[]>
  approve(taskId: string, body?: Record<string, unknown>): Promise<void>
  reject(taskId: string, body?: Record<string, unknown>): Promise<void>
  collectEvaluation(selection: RegressionSelection): Promise<CollectResult>
  /** Re-run the saved regression suite through the real quality compare pipeline. */
  compare(): Promise<CompareRow[]>
  evaluations(): Evaluation[]
}

interface BootedApp {
  app: { (req: unknown, res: unknown, next?: unknown): void }
  close(): void
}

/** Boot an isolated ServiceCat workspace and return a loopback client. */
export async function openServiceCat(options: OpenOptions = {}): Promise<ServiceCatHandle> {
  const password = options.password ?? randomBytes(20).toString('base64url')
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'tau2-servicecat-'))
  const keepDataDir = options.keepDataDir ?? false
  const service = (await createApp({ dataDir, detect: false, demos: false })) as unknown as BootedApp

  const server: Server = createServer((req, res) => service.app(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}/api`
  let cookie = ''
  let cache: Record<string, any> = {}

  async function request<T = unknown>(
    path: string,
    body?: unknown,
    method: 'GET' | 'POST' = body === undefined ? 'GET' : 'POST',
  ): Promise<{ status: number; json: T }> {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const text = await res.text()
    return { status: res.status, json: text ? (JSON.parse(text) as T) : (null as T) }
  }

  const login = await request('/auth/login', { name: 'admin', password })
  if (login.status !== 200) throw new Error(`ServiceCat admin login failed: ${login.status}`)

  async function refresh(): Promise<Record<string, unknown>> {
    const res = await request<Record<string, any>>('/state')
    if (res.status !== 200) throw new Error(`GET /state failed: ${res.status}`)
    cache = res.json
    return cache
  }

  const handle: ServiceCatHandle = {
    base,
    dataDir,
    adminPassword: password,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
      service.close()
      if (!keepDataDir) rmSync(dataDir, { recursive: true, force: true })
    },
    refresh,
    snapshot: () => cache,
    agents() {
      return (cache.agents ?? []).map((a: { id: string; enabled: boolean }) => ({ id: a.id, enabled: a.enabled }))
    },
    async createSession(agentId, channel = 'chat') {
      const res = await request<Session>('/sessions', { agentId, channel })
      if (res.status !== 201) throw new Error(`createSession failed: ${res.status} ${JSON.stringify(res.json)}`)
      await refresh()
      return res.json
    },
    async sendMessage(sid, text, clientMessageId) {
      const body: Record<string, unknown> = { text }
      if (clientMessageId) body.clientMessageId = clientMessageId
      const res = await request<{ ok: boolean }>(`/sessions/${sid}/messages`, body)
      if (res.status !== 200) throw new Error(`sendMessage failed: ${res.status} ${JSON.stringify(res.json)}`)
      await refresh()
      const s = cache.sessions.find((x: Session) => x.id === sid)
      const sent = s?.messages.findLast((m: Message) => m.role === 'user' && m.text === text)
      if (!sent) throw new Error('Sent user message was not persisted to the live session')
      return sent
    },
    session(sid) {
      return cache.sessions?.find((x: Session) => x.id === sid)
    },
    intentsFor(sid) {
      return this.session(sid)?.intents ?? []
    },
    tasksFor(sid) {
      return (cache.tasks ?? []).filter((t: Task) => t.sessionId === sid)
    },
    async decisions(taskId) {
      const res = await request<{ decisions: TaskDecision[] }>(`/tasks/${taskId}/decisions`)
      return res.json?.decisions ?? []
    },
    async approve(taskId, body = {}) {
      const res = await request(`/tasks/${taskId}/approve`, body)
      if (res.status !== 200) throw new Error(`approve failed: ${res.status} ${JSON.stringify(res.json)}`)
      await refresh()
    },
    async reject(taskId, body = {}) {
      const res = await request(`/tasks/${taskId}/reject`, body)
      if (res.status !== 200) throw new Error(`reject failed: ${res.status} ${JSON.stringify(res.json)}`)
      await refresh()
    },
    async collectEvaluation(selection) {
      const res = await request<CollectResult>('/evaluations/collect', selection)
      if (res.status !== 200) throw new Error(`collect failed: ${res.status} ${JSON.stringify(res.json)}`)
      await refresh()
      return res.json
    },
    async compare() {
      const res = await request<{ rows: CompareRow[] }>('/quality/compare', {
        policy: cache.policy,
        name: 'tau2-regression',
      })
      if (res.status !== 200) throw new Error(`compare failed: ${res.status} ${JSON.stringify(res.json)}`)
      return res.json.rows ?? []
    },
    evaluations() {
      return cache.evaluations ?? []
    },
  }

  await refresh()
  return handle
}
