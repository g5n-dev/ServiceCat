import type { DatabaseSync } from 'node:sqlite'
import type { Task, EventRecord } from '../shared.ts'

// Replace large, committed values only. Uncommitted writes and the rollback
// snapshot must always be independent of the SQLite read path.
const deferred = new WeakSet<object>()
const threshold = 8192
function defer(target: Record<string, unknown>, read: () => unknown) {
  if (deferred.has(target) || !Object.hasOwn(target, 'result')) return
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
      if (t.status === 'completed' && length > threshold) {
        const id = t.id
        defer(t, () => JSON.parse(String(job.get(id)!.body)).result)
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
