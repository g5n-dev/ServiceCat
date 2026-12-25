import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Task, EventRecord } from '../shared.ts'

// Replace large, committed values only. Uncommitted writes and the rollback
// snapshot must always be independent of the SQLite read path.
const deferred = new WeakSet<object>()
const threshold = 8192
// A long prompt must not suppress a short answer or a knowledge reference.
const metadata = new WeakMap<Task, string>()
// Long inputs must neither pin a second transcript in memory nor force a
// database read of every large result during an unrelated full save.
function signature(t: Task) {
  const encoded = JSON.stringify(summary(t))
  return encoded.length <= 4096 ? encoded : createHash('sha256').update(encoded).digest('hex')
}
export function unchangedResult(t: Task) {
  const saved = metadata.get(t)
  return saved !== undefined && deferred.has(t) && Object.hasOwn(t, 'result') && saved === signature(t)
}
function defer(target: Record<string, unknown>, read: () => unknown) {
  if (deferred.has(target) || !Object.hasOwn(target, 'result')) return
  if ((JSON.stringify(target.result)?.length ?? 0) <= threshold) return
  Object.defineProperty(target, 'result', {
    enumerable: true,
    configurable: true,
    get: read,
    set(value) {
      deferred.delete(target)
      Object.defineProperty(target, 'result', { value, enumerable: true, configurable: true, writable: true })
    },
  })
  deferred.add(target)
}
export function resultReader(db: DatabaseSync) {
  const job = db.prepare('SELECT body FROM jobs WHERE id=?')
  const event = db.prepare('SELECT body FROM events WHERE id=?')
  return {
    task(t: Task, length: number) {
      if (t.status === 'completed' && t.capabilityId !== 'knowledge.query' && length > threshold) {
        const id = t.id
        defer(t, () => JSON.parse(String(job.get(id)!.body)).result)
        if (deferred.has(t)) metadata.set(t, signature(t))
      }
    },
    event(e: EventRecord, length: number) {
      if (e.type === 'execution.completed' && e.taskId && length > threshold) {
        const id = e.id
        defer(e.data, () => {
          const row = event.get(id)
          return row ? JSON.parse(String(row.body)).data.result : undefined
        })
      }
    },
  }
}
// The staff event stream is an index. Avoid destructuring the result here,
// since that would hydrate every getter just to omit its value again.
function summary<T extends object>(target: T) {
  const out: Record<string, unknown> = { resultDeferred: true }
  for (const key of Object.keys(target)) if (key !== 'result') out[key] = target[key as keyof T]
  return out as T
}
export const streamTask = (task: Task) => (deferred.has(task) ? summary(task) : task)
export const streamEvent = (e: EventRecord) => (deferred.has(e.data) ? { ...e, data: summary(e.data) } : e)
