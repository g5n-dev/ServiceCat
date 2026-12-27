import type { DatabaseSync } from 'node:sqlite'
import { attemptOperation } from '../receiptHistory.ts'
import type { EventRecord, Session, Task } from '../shared.ts'

// A write closes between two messages in this session's append-only
// transcript. This is task state, independent of the bounded audit feed.
// Only retain references to existing rows, never another copy of a turn.
type Edge = { index: number; id: string }
type Boundary = { key: string; before?: Edge; after?: Edge; observed?: Edge }
const boundaries = new WeakMap<Task, Boundary>()
function key(t: Task) {
  return JSON.stringify([
    t.sessionId,
    t.intentId,
    t.input.orderId,
    attemptOperation(t),
    t.status,
    t.updatedAt,
  ])
}
export function closedOrder(t: Task) {
  return !!t.input.orderId && !!attemptOperation(t) && ['completed', 'failed', 'cancelled'].includes(t.status)
}
function edge(s: Session, index: number): Edge | undefined {
  const m = s.messages[index]
  return m ? { index, id: m.id } : undefined
}

// Unknown is distinct from still open. Never infer a customer's authority
// by comparing a server clock on either side of a restart.
export function closureInterval(t: Task, s: Session) {
  const b = boundaries.get(t)
  if (!b || b.key !== key(t) || t.sessionId !== s.id) return
  for (const e of [b.before, b.after, b.observed]) {
    if (e && (!Number.isSafeInteger(e.index) || e.index < 0 || s.messages[e.index]?.id !== e.id)) return
  }
  const lower = b.before?.index ?? -1
  const upper = b.after?.index ?? (b.observed?.index ?? -1) + 1
  if (lower >= upper || (b.observed && upper > b.observed.index + 1)) return
  return { lower, upper }
}

type Source = { session: Session; positions: Map<string, number>; last?: Edge; pending: Boundary[] }
// A single ordered read on upgrade, restricted to workspaces with
// terminal order jobs lacking a boundary. Gaps in retained evidence stay
// gaps. Neither wall time nor a mutable event rowid is stored as a cursor.
function backfill(db: DatabaseSync, missing: Map<string, Task>, get: (id: string) => Session | undefined) {
  const sessions = new Map<string, Source>()
  const derived = new Map<Task, Boundary>()
  for (const t of missing.values()) {
    const session = get(t.sessionId)
    if (!session) continue
    if (!sessions.has(session.id)) {
      const positions = new Map<string, number>()
      session.messages.forEach((m, i) => {
        if (m.role === 'user') positions.set(m.id, positions.has(m.id) ? -1 : i)
      })
      sessions.set(session.id, { session, positions, pending: [] })
    }
    derived.set(t, { key: key(t), observed: edge(session, session.messages.length - 1) })
  }
  if (!derived.size) return derived
  for (const row of db
    .prepare(
      `SELECT body FROM events WHERE CASE WHEN json_valid(body) THEN json_extract(body,'$.type') END IN
 ('message.received','execution.completed','execution.failed','execution.cancelled') ORDER BY rowid`,
    )
    .iterate()) {
    const e = JSON.parse(String(row.body)) as EventRecord
    const source = sessions.get(e.sessionId)
    if (!source) continue
    const { session, positions, pending } = source
    if (e.type === 'message.received') {
      const id = e.data?.messageId
      const index = typeof id === 'string' ? positions.get(id) : undefined
      if (index === undefined || index < 0) continue
      source.last = edge(session, index)
      for (const b of pending) b.after = source.last
      pending.length = 0
      continue
    }
    const t = e.taskId && missing.get(e.taskId)
    if (!t || t.sessionId !== session.id || t.intentId !== e.intentId || e.type !== 'execution.' + t.status)
      continue
    const b = derived.get(t)!
    b.before = source.last
    b.after = undefined
    pending.push(b)
  }
  return derived
}

export function orderClosures(db: DatabaseSync, tasks: Task[], get: (id: string) => Session | undefined) {
  db.exec(`CREATE TABLE IF NOT EXISTS order_closures(
 id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, body TEXT NOT NULL)`)
  const put = db.prepare(
    'INSERT INTO order_closures VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
  )
  const remove = db.prepare('DELETE FROM order_closures WHERE id=?')
  const missing = new Map(tasks.filter(closedOrder).map((t) => [t.id, t]))
  if (missing.size) {
    for (const row of db.prepare('SELECT id,body FROM order_closures').iterate()) {
      const t = missing.get(String(row.id))
      if (!t) continue
      try {
        const b = JSON.parse(String(row.body)) as Boundary
        if (b?.key !== key(t)) continue
        boundaries.set(t, b)
        missing.delete(t.id)
      } catch {
        /* Rebuild invalid derived data only from surviving evidence. */
      }
    }
  }
  function save(t: Task, b: Boundary) {
    if (!put.run(t.id, JSON.stringify(b)).changes) throw Error('订单任务关闭位置未保存')
  }
  if (missing.size) {
    const history = backfill(db, missing, get)
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const [t, b] of history) save(t, b)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const [t, b] of history) boundaries.set(t, b)
  }
  // Called within the same transaction as the job and events. Publish
  // nothing to readers until COMMIT, including on a failed retry.
  return (writes: Set<Task>, events: EventRecord[]) => {
    let updates: Map<Task, Boundary | undefined> | undefined
    for (const t of writes) {
      const prior = boundaries.get(t)
      if (!closedOrder(t)) {
        if (prior) {
          remove.run(t.id)
          ;(updates ??= new Map()).set(t, undefined)
        }
        continue
      }
      if (prior?.key === key(t)) continue
      const s = get(t.sessionId)
      if (!s) continue
      const b: Boundary = { key: key(t), observed: edge(s, s.messages.length - 1) }
      const end = events.findLastIndex(
        (e) =>
          e.taskId === t.id &&
          e.intentId === t.intentId &&
          e.sessionId === s.id &&
          e.type === 'execution.' + t.status,
      )
      if (end >= 0) {
        const next = events.find((e, n) => n > end && e.sessionId === s.id && e.type === 'message.received')
        if (next) {
          const at = s.messages.findIndex((m) => m.role === 'user' && m.id === next.data.messageId)
          if (at >= 0) {
            b.before = edge(s, at - 1)
            b.after = edge(s, at)
          }
        } else b.before = b.observed
      }
      save(t, b)
      ;(updates ??= new Map()).set(t, b)
    }
    if (updates)
      return () => {
        for (const [t, b] of updates)
          if (b) boundaries.set(t, b)
          else boundaries.delete(t)
      }
  }
}
