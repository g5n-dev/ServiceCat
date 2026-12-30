import { resultReader, unchangedResult } from './lazyResult.ts'
import { orderClosures } from './journalPosition.ts'
import { workspaceWriter, workspaceLifetime } from './workspaceLifetime.ts'
import type { AuditEntry } from './auditOutbox.ts'
import { recordWorkspaceVersion } from './workspaceVersions.ts'
import type { Token } from '../workspaceContracts.ts'
import { openUsage } from './usage.ts'
import { defaultInterruption } from '../speech.ts'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { State, EventRecord, Intent, Session, Task, TurnReview } from '../shared.ts'
import type { TaskDecision, DecisionAction } from '../execution.ts'
import { taskDecision } from './decisionLog.ts'
import type { Comparison, PolicyReport } from '../quality.ts'
import type { ReleaseRequest } from '../release.ts'
import { seed, attachDemoCard, version } from './seed.ts'
import { defaultCards } from '../cards.ts'
export type Changes = {
  sessions: Session[]
  reviewed?: Session[]
  tasks: Task[]
  events: EventRecord[]
  config: boolean
  fullConfig?: boolean
  orders?: boolean
  reset: boolean
}
export type { Token } from '../workspaceContracts.ts'
export type Observation = Pick<EventRecord, 'type' | 'data'>

// A transaction's write set is independent of whether it publishes audit events.
// Only review changes have a narrower audience than the session itself.
type WriteScope = {
  appendOnly?: boolean
  session?: Session
  reviewed?: Session
  tasks?: Task[]
  config?: boolean
  experiment?: Comparison | PolicyReport
  full?: boolean
}

// This is the UI/trace replay window only. Usage migrations read the original
// events independently and must still fail if a counter cannot be rebuilt.
function recentEvents(db: DatabaseSync, reader: ReturnType<typeof resultReader>) {
  const rows = db.prepare('SELECT body FROM events ORDER BY time DESC,rowid DESC LIMIT 3000').iterate()
  const events: EventRecord[] = []
  let count = 0
  for (const row of rows) {
    count++
    let event: EventRecord
    try {
      event = JSON.parse(String(row.body))
    } catch {
      continue
    }
    if (
      event &&
      typeof event.type === 'string' &&
      event.type &&
      Number.isFinite(event.time) &&
      event.data &&
      typeof event.data === 'object' &&
      !Array.isArray(event.data)
    ) {
      reader.event(event, String(row.body).length)
      events.push(event)
    }
  }
  if (events.length !== count)
    console.warn(
      `ServiceCat 载入近期事件时跳过 ${count - events.length} 条损坏记录，原记录仍按留存策略保留。`,
    )
  return events.reverse()
}

export function openStore(dir: string, demos: boolean, tenantId = 'default') {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const resources = workspaceLifetime()
  try {
    resources.keep(workspaceWriter(dir))
    const file = join(dir, 'studio.sqlite')
    const db = resources.keep(new DatabaseSync(file))
    chmodSync(file, 0o600)
    return loadStore(db, dir, demos, tenantId, resources.close)
  } catch (error) {
    resources.close()
    throw error
  }
}

function loadStore(db: DatabaseSync, dir: string, demos: boolean, tenantId: string, release: () => void) {
  let closed = false
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS policy_experiments(id TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS experiment_summaries(id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS expire_experiment AFTER DELETE ON experiment_summaries
 BEGIN DELETE FROM policy_experiments WHERE id=OLD.id; END;
 CREATE TABLE IF NOT EXISTS task_decisions(id TEXT PRIMARY KEY, taskId TEXT NOT NULL, sessionId TEXT NOT NULL, traceId TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
 CREATE INDEX IF NOT EXISTS idx_task_decisions_task ON task_decisions(taskId, at, id);
 CREATE INDEX IF NOT EXISTS idx_task_decisions_trace ON task_decisions(traceId, at, id);
 CREATE TRIGGER IF NOT EXISTS task_decisions_no_update BEFORE UPDATE ON task_decisions BEGIN SELECT RAISE(FAIL, 'task decisions are immutable'); END;
 CREATE TRIGGER IF NOT EXISTS task_decisions_no_delete BEFORE DELETE ON task_decisions BEGIN SELECT RAISE(FAIL, 'task decisions are immutable'); END;
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, time INTEGER, body TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS by_time ON events(time);`)
  const reader = resultReader(db)
  const doc = db.prepare('SELECT body FROM workspace WHERE id=1').get()
  const state: State = doc ? JSON.parse(String(doc.body)) : seed(demos, tenantId)
  state.interruption ??= structuredClone(defaultInterruption)
  state.interruption.sustainRatio ??= defaultInterruption.sustainRatio
  const legacy = !doc || Array.isArray(state.sessions)
  if (!legacy) {
    state.sessions = db
      .prepare('SELECT body FROM sessions ORDER BY rowid DESC')
      .all()
      .map((e) => JSON.parse(String(e.body)))
    state.tasks = []
    for (const { body } of db.prepare('SELECT body FROM jobs ORDER BY rowid DESC').iterate()) {
      const serialized = String(body)
      const task = JSON.parse(serialized)
      reader.task(task, serialized.length)
      state.tasks.push(task)
    }
  }
  if (doc) state.events = recentEvents(db, reader)
  const meter = openUsage(db)
  state.modelUsage = meter.read()
  const migrateCards = !Array.isArray(state.cards)
  if (migrateCards) {
    state.cards = defaultCards()
    attachDemoCard(state)
  }
  const put = db.prepare('INSERT OR REPLACE INTO workspace VALUES (1,?)')
  // Task completion can change the shared order book. A read, a sandbox
  // write or a connector response need not rewrite all tenant configuration.
  // Keep a value snapshot because built-in writes mutate orders in place.
  let committedOrders = JSON.stringify(state.orders)
  const persist = (table: string) =>
    db.prepare('INSERT INTO ' + table + ' VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
  const saveSession = persist('sessions'),
    saveTask = persist('jobs')
  const saveDecision = db.prepare(
    'INSERT INTO task_decisions(id,taskId,sessionId,traceId,at,body) VALUES (?,?,?,?,?,?)',
  )
  const sessionById = db.prepare('SELECT body FROM sessions WHERE id=?')
  const insert = db.prepare('INSERT INTO events VALUES (?,?,?)')
  const deleteOldEvents = db.prepare('DELETE FROM events WHERE time<?')
  const reportById = db.prepare(
    'SELECT p.body, s.body AS summary FROM policy_experiments p JOIN experiment_summaries s ON s.id=p.id WHERE p.id=?',
  )
  const addReport = db.prepare('INSERT INTO policy_experiments(id,body) VALUES(?,?)')
  const indexReport = db.prepare('INSERT OR IGNORE INTO experiment_summaries(id,at,body) VALUES(?,?,?)')
  const updateReport = db.prepare('UPDATE experiment_summaries SET body=? WHERE id=?')
  // Migrate existing snapshots, including installations that only saved summaries.
  for (const summary of [...(state.policyReports ?? [])].reverse())
    indexReport.run(summary.id, summary.at, JSON.stringify(summary))
  const summaries = db.prepare('SELECT body FROM experiment_summaries ORDER BY at DESC,rowid DESC LIMIT 2000')
  const summaryById = db.prepare('SELECT body FROM experiment_summaries WHERE id=?')
  const trimReports = db.prepare(
    `DELETE FROM experiment_summaries
     WHERE (at < ? OR rowid IN (SELECT rowid FROM experiment_summaries ORDER BY rowid DESC LIMIT -1 OFFSET 2000))
       AND id NOT IN (SELECT value FROM json_each(?))`,
  )
  function trimExperiments(cutoff = Date.now() - state.settings.retentionDays * 86400000) {
    trimReports.run(cutoff, JSON.stringify((state.policyReports ?? []).map((r) => r.id)))
  }
  // Live speech settings are delivered on commit, independently of the 32ms
  // UI notification batch. Only a replacement after a successful write emits.
  const commitListeners = new Set<(events: readonly EventRecord[], ms: number) => void>()
  const speechListeners = new Set<() => void>()
  let publishedSpeech = state.interruption
  const listeners = new Set<(change: Changes, tokens: Token[]) => void>()
  const lookup = new Map<string, Session>(),
    jobs = new Map<string, Task>()
  const traces = new Map<string, string>()
  let pending: EventRecord[] = doc ? [] : [...state.events]
  let pendingDecisions: TaskDecision[] = []
  let notify: NodeJS.Timeout | undefined
  const changes = {
    sessions: new Set<Session>(),
    reviewed: new Set<Session>(),
    tasks: new Set<Task>(),
    events: [] as EventRecord[],
    config: false,
    fullConfig: false,
    orders: false,
    reset: false,
  }
  const tokens = new Map<string, Token>()
  const queue = () => {
    notify ??= setTimeout(() => {
      notify = undefined
      const update = {
        sessions: [...changes.sessions],
        reviewed: changes.reviewed.size ? [...changes.reviewed] : undefined,
        tasks: [...changes.tasks],
        events: changes.events,
        config: changes.config,
        fullConfig: changes.fullConfig,
        orders: changes.orders,
        reset: changes.reset,
      }
      const clips = [...tokens.values()]
      changes.sessions.clear()
      changes.reviewed.clear()
      changes.tasks.clear()
      changes.events = []
      changes.config = false
      changes.fullConfig = false
      changes.orders = false
      changes.reset = false
      tokens.clear()
      for (const fn of listeners) fn(update, clips)
    }, 32)
  }
  function stream(sessionId: string, messageId: string, text: string) {
    if (!listeners.size) return
    tokens.set(sessionId, { sessionId, messageId, text })
    queue()
  }
  function index() {
    for (const s of state.sessions) lookup.set(s.id, s)
    for (const t of state.tasks) jobs.set(t.id, t)
  }
  index()
  function getSession(id: string) {
    let s = lookup.get(id)
    if (!s) {
      s = state.sessions.find((s) => s.id === id)
      if (s) lookup.set(id, s)
    }
    return s
  }
  const stageClosures = orderClosures(db, legacy ? [] : state.tasks, getSession)
  // Public save() supports legacy callers that mutate state directly without
  // events. Scoped writers below always identify the rows they own.
  function save(all = false) {
    flush({ full: all || !pending.length })
  }
  function flush(scope: WriteScope, eventStart = 0) {
    if (closed) return
    const start = performance.now()
    const { full = false, session, reviewed, experiment, appendOnly } = scope
    const config =
      full ||
      scope.config ||
      (!appendOnly && pending.some((e) => !e.sessionId || e.type.startsWith('config.')))
    const orders =
      config ||
      scope.tasks?.some((t) => t.input.orderId) ||
      pending.some((e) => e.type === 'execution.completed')
        ? JSON.stringify(state.orders)
        : committedOrders
    const ordersChanged = orders !== committedOrders
    const sessions = new Set<Session>(full ? [...state.sessions].reverse() : []),
      tasks = new Set<Task>(full ? [...state.tasks].reverse() : scope.tasks)
    if (full) index()
    if (session) sessions.add(session)
    for (const e of pending) {
      if (!appendOnly && e.sessionId) {
        const s = getSession(e.sessionId)
        if (s) sessions.add(s)
      }
      if (e.taskId) {
        const t = jobs.get(e.taskId) || state.tasks.find((t) => t.id === e.taskId)
        if (t) tasks.add(t)
      }
    }
    // A rejected retention change must never have deleted the previous history.
    const cutoff = pending.some((e) => e.type === 'config.settings.saved')
      ? Date.now() - state.settings.retentionDays * 86400000
      : undefined
    const savedTasks: [Task, number][] = []
    const savedEvents: [EventRecord, number][] = []
    // A committed action, its task, customer feedback and audit events share a transaction.
    let usage = state.modelUsage
    let publishClosures: (() => void) | undefined
    db.exec('BEGIN IMMEDIATE')
    try {
      if (config || ordersChanged) {
        const { events, sessions, tasks, modelUsage, ...other } = state
        if (!put.run(JSON.stringify(other)).changes) throw Error('工作空间未保存')
      }
      if (experiment && 'rows' in experiment) {
        addReport.run(experiment.id, JSON.stringify(experiment))
        indexReport.run(experiment.id, experiment.at, JSON.stringify(state.policyReports![0]))
        trimExperiments()
      } else if (experiment) updateReport.run(JSON.stringify(experiment), experiment.id)
      if (cutoff !== undefined) deleteExpired(cutoff)
      for (const s of sessions)
        if (!saveSession.run(s.id, JSON.stringify(s)).changes) throw Error('会话未保存')
      if (
        reviewed &&
        !sessions.has(reviewed) &&
        !saveSession.run(reviewed.id, JSON.stringify(reviewed)).changes
      )
        throw Error('会话复核未保存')
      for (const t of tasks) {
        if (unchangedResult(t)) continue
        const body = JSON.stringify(t)
        if (!saveTask.run(t.id, body).changes) throw Error('任务未保存')
        savedTasks.push([t, body.length])
      }
      for (const decision of pendingDecisions)
        if (
          !saveDecision.run(
            decision.id,
            decision.taskId,
            decision.sessionId,
            decision.traceId,
            decision.at,
            JSON.stringify(decision),
          ).changes
        )
          throw Error('决策台账未保存')
      for (const event of pending) {
        const body = JSON.stringify(event)
        savedEvents.push([event, body.length])
        if (!insert.run(event.id, event.time, body).changes) throw Error('事件未保存')
        if (event.type === 'model.completed') meter.record(event)
      }
      if (tasks.size) publishClosures = stageClosures(tasks, pending)
      if (pending.some((e) => e.type === 'model.completed')) usage = meter.read()
      db.exec('COMMIT')
      committedOrders = orders
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    publishClosures?.()
    for (const [t, length] of savedTasks) {
      jobs.set(t.id, t)
      reader.task(t, length)
    }
    for (const [e, length] of savedEvents) reader.event(e, length)
    if (cutoff !== undefined) trimMemory(cutoff)
    // A staged message must not evict an unrelated conversation's trace if its write rolls back.
    while (traces.size > 30000) traces.delete(traces.keys().next().value!)
    state.modelUsage = usage
    if (
      state.interruption !== publishedSpeech ||
      (speechListeners.size && pending.some((e) => e.type === 'phone.confirmed'))
    ) {
      publishedSpeech = state.interruption
      for (const refresh of speechListeners) {
        try {
          refresh()
        } catch {
          // A transport failure cannot undo the committed configuration or
          // prevent the remaining live connections from receiving it.
          speechListeners.delete(refresh)
          console.warn('语音连接更新失败，已解除该连接的订阅')
        }
      }
    }
    if (listeners.size) {
      if (reviewed && !sessions.has(reviewed)) changes.reviewed.add(reviewed)
      for (const s of sessions) {
        changes.sessions.add(s)
        tokens.delete(s.id)
      }
      for (const t of tasks) changes.tasks.add(t)
      changes.events.push(...pending)
      changes.config ||= config
      // An eventless edit must survive coalescing with a later policy-only edit.
      changes.fullConfig ||= !!scope.config && !pending.some((e, i) => i >= eventStart && !e.sessionId)
      changes.orders ||= ordersChanged
      changes.reset ||= !!full
      queue()
    }
    if (commitListeners.size) {
      const ms = performance.now() - start
      for (const observe of commitListeners) {
        try {
          observe(pending, ms)
        } catch {
          commitListeners.delete(observe)
        }
      }
    }
    pending = []
    pendingDecisions = []
    if (state.events.length > 3000) state.events.splice(0, state.events.length - 3000)
  }
  // Only for synchronous changes to shallow fields, appended messages and
  // the provisional intent at the end of a session.
  // Roll back in place because SSE, receipt lookup and the scheduler all hold
  // references to these objects. Never copy the full attachment history.
  function commitInteraction(scope: WriteScope, objects: object[], keys: string[], stage: () => void) {
    if (closed) throw new Error('工作空间已关闭')
    const session = scope.session ?? scope.reviewed
    if (session) objects.push(session)
    const before = objects.map((target) => [target, { ...target }] as const)
    const messageCount = session?.messages.length
    const intentCount = session?.intents.length
    const lastIntent = session?.intents.at(-1)
    const queued = pending.length
    const queuedDecisions = pendingDecisions.length
    const eventCount = state.events.length
    const traceKeys = keys.map((key) => [key, traces.get(key)] as const)
    try {
      stage()
      flush(scope, queued)
    } catch (error) {
      for (const [target, snapshot] of before) {
        for (const key of Object.keys(target))
          if (!Object.hasOwn(snapshot, key)) Reflect.deleteProperty(target, key)
        Object.assign(target, snapshot)
      }
      if (session) {
        session.messages.length = messageCount!
        session.intents.length = intentCount!
        if (lastIntent) session.intents[intentCount! - 1] = lastIntent
      }
      pending.length = queued
      pendingDecisions.length = queuedDecisions
      state.events.length = eventCount
      for (const [key, value] of traceKeys) {
        if (value === undefined) traces.delete(key)
        else traces.set(key, value)
      }
      throw error
    }
  }
  // Observations in one synchronous media transition share a durable commit.
  // Roll back every new audio trace if any observation fails to persist.
  function appendEvents(sessionId: string, observations: readonly Observation[]) {
    if (!observations.length) return
    const keys = [sessionId, 'draft:' + sessionId]
    for (const { data } of observations) {
      if (typeof data.speechId === 'string') keys.push('audio:' + sessionId + ':' + data.speechId)
    }
    commitInteraction({ appendOnly: pending.length === 0 }, [], keys, () => {
      for (const { type, data } of observations) emit(type, sessionId, data)
    })
  }
  function commitTask(
    job: Task,
    intent: Intent | undefined,
    stage: () => void,
    successors: Task[] = [],
    related: Intent[] = [],
  ) {
    // Built-in writes affect at most one order. Success can also hand off
    // customer feedback to the direct successors of this particular job.
    const objects: object[] = [job, ...successors, ...related]
    if (intent) objects.push(intent)
    const order = job.input.orderId && state.orders?.find((o) => o.id === job.input.orderId)
    if (order) objects.push(order)
    commitInteraction(
      { session: getSession(job.sessionId), tasks: [job, ...successors] },
      objects,
      [job.id, job.intentId, job.sessionId, ...successors.flatMap((child) => [child.id, child.intentId])],
      stage,
    )
  }
  // Configuration writers replace top-level fields. Existing nested objects
  // must remain unchanged until commit, including any version being replaced.
  function commitConfig(stage: () => void, reviewed?: Session) {
    const before = { ...state }
    const queued = pending.length
    commitInteraction({ config: true, reviewed }, [state], [], () => {
      stage()
      recordWorkspaceVersion(state, before, pending.length > queued ? pending.at(-1) : undefined)
    })
  }
  const recorded = db.prepare('SELECT 1 FROM events WHERE id=?')
  function acceptAudit(entry: AuditEntry) {
    if (recorded.get(entry.id)) return
    if (entry.time < Date.now() - state.settings.retentionDays * 86400000) return
    const event: EventRecord = { ...entry, sessionId: '', tenantId, version: 1, traceId: entry.id }
    commitConfig(() => {
      pending.push(event)
      state.events.push(event)
    })
  }
  function startSession(session: Session) {
    // emit() indexes the new session immediately. A rejected insert must also
    // invalidate that lookup or a retry will acknowledge a phantom session.
    state.sessions.unshift(session)
    try {
      commitSession(session, () => {
        emit('session.started', session.id, {
          channel: session.channel,
          simulation: session.simulation?.sandbox
            ? { delayMs: session.simulation.delayMs, fail: session.simulation.fail, sandbox: true }
            : session.simulation,
        })
        if (session.phone)
          emit(session.phone.phase === 'ringing' ? 'phone.ringing' : 'phone.answered', session.id, {
            direction: session.phone.direction,
          })
      })
    } catch (error) {
      state.sessions.shift()
      lookup.delete(session.id)
      throw error
    }
  }
  function commitSession(
    session: Session,
    stage: () => void,
    messageId?: string,
    provisional?: Intent,
    related: object[] = [],
    candidates?: Task[],
  ) {
    const keys = [session.id, 'draft:' + session.id]
    if (messageId) keys.push('turn:' + session.id + ':' + messageId)
    const objects = [...related]
    if (provisional) {
      objects.push(provisional)
      keys.push(provisional.id)
    }
    // An input can close pending steps in its receipt transaction. Snapshot
    // only this session's candidates and mutable owners. flush() writes just
    // the rows selected by the staged execution events.
    if (candidates?.length) {
      const owners = new Set<string>()
      for (const job of candidates) {
        if (job.sessionId !== session.id) throw new Error('任务与会话不匹配')
        objects.push(job)
        owners.add(job.intentId)
        keys.push(job.id, job.intentId)
      }
      for (const owner of session.intents)
        if (owner.status === 'missing' || owners.has(owner.id)) objects.push(owner)
    }
    commitInteraction({ session }, objects, keys, stage)
  }
  // WebSocket receipts are sent only once this event and its trace bindings
  // are durable. A failed preview must not claim the next input's trace.
  function recordSpeech(session: Session, type: string, data: Record<string, unknown>) {
    appendEvents(session.id, [{ type, data }])
  }
  // A reply may span committed tasks, model streaming and other turns. On a
  // failed flush restore only this session's last durable checkpoint. Reading
  // SQLite on failure avoids copying the transcript on every successful turn.
  function saveReply(session: Session, turnId: string, failure: () => void) {
    try {
      flush({ session })
    } catch (error) {
      const trace = traces.get('turn:' + session.id + ':' + turnId)
      // Supersession events use the older intent's trace, but the rejected
      // turn owns the replacement. Roll back both sides of that transition.
      const ids = new Set(session.intents.filter((i) => i.messageId === turnId).map((i) => i.id))
      const rejected = new Set(
        pending.filter(
          (e) =>
            e.sessionId === session.id &&
            (!trace ||
              e.traceId === trace ||
              (e.type === 'intent.superseded' && ids.has(String(e.data.replacement)))),
        ),
      )
      pending = pending.filter((e) => !rejected.has(e))
      state.events = state.events.filter((e) => !rejected.has(e))
      tokens.delete(session.id)
      const row = sessionById.get(session.id)
      if (!row) throw error
      const checkpoint: Session = JSON.parse(String(row.body))
      // The scheduler holds direct references to intents of committed tasks.
      const current = new Map(session.intents.map((i) => [i.id, i]))
      checkpoint.intents = checkpoint.intents.map((saved) => {
        const intent = current.get(saved.id)
        if (!intent) return saved
        for (const key of Object.keys(intent)) if (!Object.hasOwn(saved, key)) delete intent[key]
        return Object.assign(intent, saved)
      })
      for (const key of Object.keys(session)) if (!Object.hasOwn(checkpoint, key)) delete session[key]
      Object.assign(session, checkpoint)
      if (session.pendingReply?.turnId === turnId) {
        const involved = session.intents.filter((i) => i.messageId === turnId)
        const last = session.intents.at(-1)
        commitSession(
          session,
          () => {
            // A successful model call is still billable if delivery failed.
            for (const event of rejected)
              if (event.type === 'model.completed')
                emit(event.type, session.id, event.data, undefined, event.intentId)
            failure()
          },
          turnId,
          last?.status === 'provisional' ? last : undefined,
          involved,
        )
      }
      throw error
    }
  }
  // Keep the original inputs and predictions out of workspace snapshots and SSE.
  // Applying a policy only updates its summary, never the immutable evidence.
  function listExperiments(): PolicyReport[] {
    return summaries.all().map((row) => JSON.parse(String(row.body)))
  }
  function hasExperiment(id: string) {
    return !!summaryById.get(id) || !!state.policyReports?.some((r) => r.id === id)
  }
  function getExperimentSummary(id: string): PolicyReport | undefined {
    const row = summaryById.get(id)
    return row ? JSON.parse(String(row.body)) : state.policyReports?.find((r) => r.id === id)
  }
  function getExperiment(id: string) {
    const row = reportById.get(id)
    if (!row) return
    const report = JSON.parse(String(row.body)) as Comparison & { fingerprint?: string }
    const summary: PolicyReport = JSON.parse(String(row.summary))
    if (summary.appliedAt) report.appliedAt = summary.appliedAt
    return report
  }
  function commitExperiment(write: () => void) {
    if (closed) throw new Error('工作空间已关闭')
    const { policy, versions, policyReports, release, workspaceHistory, policyRevision } = state
    const queued = pending.length
    const events = state.events.length
    try {
      write()
    } catch (error) {
      Object.assign(state, { policy, versions, policyReports })
      if (release) state.release = release
      if (workspaceHistory) state.workspaceHistory = workspaceHistory
      else delete state.workspaceHistory
      if (policyRevision !== undefined) state.policyRevision = policyRevision
      else delete state.policyRevision
      pending.length = queued
      state.events.length = events
      throw error
    }
  }
  function saveExperiment(report: Comparison) {
    commitExperiment(() => {
      const { rows, ...summary } = report
      state.policyReports = [structuredClone(summary), ...(state.policyReports || [])].slice(0, 20)
      emit('config.policy.compared', '', {
        operator: report.operator,
        source: report.source,
        report: report.id,
        total: report.total,
        regressed: report.regressed,
      })
      flush({ experiment: report })
    })
  }
  function applyExperiment(
    report: Comparison,
    operator: string,
    approval?: Pick<ReleaseRequest, 'id' | 'checks'>,
  ) {
    commitExperiment(() => {
      const current = state.policyReports?.find((r) => r.id === report.id)
      if (!current || current.appliedAt) throw new Error('报告已应用或已过期，请重新评测')
      const release = state.release
      const applied = { ...current, appliedAt: Date.now() }
      const before = { ...state }
      const snapshot = version(state, '策略调整前自动备份')
      if (release?.config.enabled) {
        const request = release.requests.find((r) => r.id === approval?.id)
        if (
          !approval ||
          !request ||
          request.reportId !== report.id ||
          request.status !== 'approved' ||
          request.configVersion !== release.config.version ||
          !approval.checks.length ||
          !approval.checks.every((c) => c.passed)
        )
          throw Error('策略上线门禁已启用，请使用评测报告提交上线申请')
        applied.appliedAt = Math.max(
          applied.appliedAt,
          ...release.requests.map((r) => (r.publishedAt ?? 0) + 1),
        )
        const published: ReleaseRequest = {
          ...request,
          status: 'published',
          checks: approval.checks,
          publishedAt: applied.appliedAt,
          publishedBy: operator,
          publishedRevision: (state.policyRevision ?? 0) + 1,
          backupId: snapshot.id,
        }
        state.release = { ...release, requests: release.requests.map((r) => (r === request ? published : r)) }
        emit('config.release.published', '', {
          operator,
          key: request.id,
          report: report.id,
          backup: snapshot.id,
        })
      }
      state.versions = [snapshot, ...state.versions]
      state.policy = { ...report.candidate }
      state.policyReports = state.policyReports!.map((r) => (r.id === report.id ? applied : r))
      emit('config.policy.applied', '', { operator, report: report.id, backup: snapshot.id })
      recordWorkspaceVersion(state, before, pending.at(-1), {
        reportId: report.id,
        requestId: release?.config.enabled ? approval?.id : undefined,
        note: report.name,
        ab: !!report.ab,
      })
      flush({ experiment: applied })
    })
  }
  // Persist review-only edits without appending a conversation event or
  // taking ownership of its live trace. Linked configuration changes use commitConfig.
  function saveReview(session: Session, messageId: string, review: TurnReview | null) {
    const previous = session.turnReviews
    const next = { ...previous }
    if (review) next[messageId] = review
    else delete next[messageId]
    if (Object.keys(next).length) session.turnReviews = next
    else delete session.turnReviews
    try {
      flush({ reviewed: session })
    } catch (error) {
      if (previous) session.turnReviews = previous
      else delete session.turnReviews
      throw error
    }
  }
  function emit(
    type: string,
    sessionId = '',
    data: Record<string, unknown> = {},
    taskId?: string,
    intentId?: string,
  ) {
    if (closed) return
    const session = sessionId ? getSession(sessionId) : undefined
    // Keep provisional speech apart from the active reply. A short
    // acknowledgement owns its own trace without stealing the live generation.
    const current = sessionId && traces.get(sessionId)
    const hypothesis = 'draft:' + sessionId
    const acknowledgement = type === 'interaction.backchannel' && !!data.messageId
    const incoming = type === 'message.received' || type === 'message.user' || acknowledgement
    const audio = typeof data.speechId === 'string' ? data.speechId : undefined
    const draft =
      type === 'asr.partial.received' ||
      type === 'intent.hypothesis.updated' ||
      type === 'intent.preloaded' ||
      type === 'planning.prepared'
    let traceId: string
    const priorTurn = typeof data.turnId === 'string' && traces.get('turn:' + sessionId + ':' + data.turnId)
    if (priorTurn && (type.startsWith('tts.') || type.startsWith('sim.') || type === 'voice.playback'))
      traceId = priorTurn
    else if (audio) {
      traceId = audio
      if (type === 'audio.speech.started' || type === 'asr.preview') traces.set(hypothesis, audio)
      if (type === 'asr.failed' && traces.get(hypothesis) === audio) traces.delete(hypothesis)
    } else if (incoming) {
      const submitted = session?.messages.at(-1)?.clientMessageId
      const speech = submitted && traces.get('audio:' + sessionId + ':' + submitted)
      const tentative = traces.get(hypothesis)
      traceId = speech || (!traces.has('audio:' + sessionId + ':' + tentative) && tentative) || randomUUID()
      if (!speech || speech === tentative) traces.delete(hypothesis)
      if (!acknowledgement) traces.set(sessionId, traceId)
      if (data.messageId) traces.set('turn:' + sessionId + ':' + data.messageId, traceId)
    } else if (draft) {
      traceId = traces.get(hypothesis) || randomUUID()
      traces.set(hypothesis, traceId)
    } else {
      traceId =
        (type !== 'intent.recognized' &&
          ((taskId && traces.get(taskId)) || (intentId && traces.get(intentId)))) ||
        current ||
        randomUUID()
      if (sessionId && !current) traces.set(sessionId, traceId)
      if (type === 'intent.withdrawn' && traceId === traces.get(hypothesis)) traces.delete(hypothesis)
    }
    if (audio) traces.set('audio:' + sessionId + ':' + audio, audio)
    if (intentId) traces.set(intentId, traceId)
    if (taskId) traces.set(taskId, traceId)
    const event: EventRecord = {
      id: randomUUID(),
      time: Date.now(),
      version: 1,
      tenantId,
      sessionId,
      agentId: session?.agentId,
      intentId,
      taskId,
      type,
      data: session?.simulation?.sandbox || session?.sandbox ? { ...data, sandbox: true } : data,
      traceId,
    }
    pending.push(event)
    state.events.push(event)
  }
  for (const e of state.events) {
    if (
      e.sessionId &&
      (!traces.has(e.sessionId) || e.type === 'message.received' || e.type === 'message.user')
    )
      traces.set(e.sessionId, e.traceId)
    if ((e.type === 'message.received' || e.type === 'message.user') && e.data.messageId)
      traces.set('turn:' + e.sessionId + ':' + e.data.messageId, e.traceId)
    for (const key of [e.taskId, e.intentId]) if (key) traces.set(key, e.traceId)
  }
  function deleteExpired(cutoff: number) {
    trimExperiments(cutoff)
    meter.trim()
    deleteOldEvents.run(cutoff)
  }
  function trimMemory(cutoff: number) {
    const kept = state.events.filter((e) => e.time >= cutoff)
    if (listeners.size && kept.length !== state.events.length) {
      // Merging cannot remove old audit records from already connected clients.
      changes.reset = true
      queue()
    }
    state.events = kept
  }
  function trim() {
    const cutoff = Date.now() - state.settings.retentionDays * 86400000
    deleteExpired(cutoff)
    trimMemory(cutoff)
  }
  if (legacy || migrateCards) save(true)
  trim()
  function recordDecision(
    job: Task,
    action: DecisionAction,
    actor: { id?: string; name: string } | undefined,
    outcome: string,
    note?: string,
  ) {
    const session = getSession(job.sessionId)
    if (!session) throw new Error('决策关联会话不存在')
    const previous = db
      .prepare('SELECT id FROM task_decisions WHERE taskId=? ORDER BY at DESC,rowid DESC LIMIT 1')
      .get(job.id) as { id: string } | undefined
    const traceId =
      traces.get(job.id) ?? state.events.findLast((event) => event.taskId === job.id)?.traceId ?? ''
    pendingDecisions.push(
      taskDecision(state, session, job, {
        action,
        actor,
        outcome,
        note,
        traceId,
        tenantId,
        priorDecisionId: pendingDecisions.findLast((item) => item.taskId === job.id)?.id ?? previous?.id,
      }),
    )
  }
  function listDecisions(taskId: string) {
    return (
      db.prepare('SELECT body FROM task_decisions WHERE taskId=? ORDER BY at,rowid').all(taskId) as {
        body: string
      }[]
    )
      .map((row) => JSON.parse(row.body) as TaskDecision)
      .filter((row) => row.tenantId === tenantId && row.taskId === taskId)
  }
  const timer = setInterval(trim, 3600000).unref()
  return {
    state,
    sqlDir: join(dir, 'sql'),
    tokenUsage: meter.tokens,
    save,
    commitTask,
    commitConfig,
    acceptAudit,
    startSession,
    // Pure observations do not mutate conversation state. Never rewrite the
    // whole transcript or notify transcript subscribers just for a media event.
    appendEvents,
    appendEvent(type: string, sessionId: string, data: Record<string, unknown>) {
      appendEvents(sessionId, [{ type, data }])
    },
    commitSession,
    recordSpeech,
    recordDecision,
    listDecisions,
    saveReply,
    commitExperiment,
    saveExperiment,
    applyExperiment,
    getExperiment,
    listExperiments,
    getExperimentSummary,
    hasExperiment,
    saveReview,
    emit,
    listeners,
    speechListeners,
    commitListeners,
    trim,
    stream,
    getSession,
    getTask: (id: string) => jobs.get(id),
    hasSession: (id: string) => lookup.has(id),
    close() {
      if (closed) return
      clearInterval(timer)
      try {
        save(true)
      } finally {
        closed = true
        speechListeners.clear()
        commitListeners.clear()
        clearTimeout(notify)
        release()
      }
    },
  }
}
