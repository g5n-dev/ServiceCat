import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EventRecord } from '../execution.ts'

export type AuditEntry = Pick<EventRecord, 'id' | 'time' | 'type' | 'data'>
export type AuditSink = (entry: AuditEntry) => void

// The source DB owns the change. Persist only the public audit fields with it.
// After COMMIT, mirror them into the workspace. The event ID survives a crash
// between the workspace write and acknowledgement in this database.
export function auditOutbox(db: DatabaseSync, publish: AuditSink) {
  db.exec('CREATE TABLE IF NOT EXISTS audit_outbox (id TEXT PRIMARY KEY, body TEXT NOT NULL)')
  const write = db.prepare('INSERT INTO audit_outbox VALUES (?,?)')
  const next = db.prepare('SELECT id,body FROM audit_outbox ORDER BY rowid LIMIT 1')
  const remove = db.prepare('DELETE FROM audit_outbox WHERE id=?')
  return {
    enqueue(type: string, data: AuditEntry['data']) {
      if (db.isTransaction === false) throw Error('审计事件必须与业务变更一同提交')
      const entry: AuditEntry = { id: randomUUID(), time: Date.now(), type, data }
      if (!write.run(entry.id, JSON.stringify(entry)).changes) throw Error('审计事件未入队')
    },
    flush() {
      // A committed operation must not look rejected if only its mirror is down.
      try {
        for (let row = next.get(); row; row = next.get()) {
          const entry: AuditEntry = JSON.parse(String(row.body))
          publish(entry)
          if (!remove.run(row.id).changes) throw Error('审计确认未写入')
        }
      } catch {
        console.warn('工作台审计待同步，将在下次提交或重启时重试')
      }
    },
  }
}
