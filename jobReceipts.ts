import type { EventRecord, Task } from './execution.ts'

export const receipts = new Set([
  'execution.queued',
  'execution.dispatched',
  'execution.completed',
  'execution.failed',
  'execution.waiting_approval',
  'execution.approved',
  'execution.approval_invalidated',
  'execution.uncertain',
  'execution.reconciled',
  'execution.cancelled',
  'execution.paused',
  'execution.retrying',
  'execution.receipt_reported',
  'execution.receipt_withdrawal_requested',
  'execution.dependency_ready',
  'execution.receipt_accepted',
  'execution.receipt_rejected',
  'execution.cancellation_unavailable',
])

export type ReceiptEvent = Pick<
  EventRecord,
  'type' | 'id' | 'sessionId' | 'taskId' | 'intentId' | 'time' | 'data'
>
type Item = { job: Task; event: ReceiptEvent; saved?: true; gap?: true; after?: string; initial?: true }

export function recordedFor(job: Task) {
  const log = job.receiptLog
  if (
    log &&
    log.sessionId === job.sessionId &&
    log.intentId === job.intentId &&
    log.taskId === job.id &&
    Array.isArray(log.items) &&
    log.items.length <= 16
  )
    return log
}

// A stored trace supplements the bounded event window. Prefer the original
// event whenever it survives. The sequence preserves same-millisecond
// starts across tasks, independent of the reverse task list and plan rank.
export function jobReceipts(jobs: Map<string, Task>, events: EventRecord[]) {
  const current: Item[] = []
  if (!jobs.size) return current
  const index = new Map<string, number>()
  for (const event of events) {
    const job = event.taskId && jobs.get(event.taskId)
    if (
      !job ||
      event.sessionId !== job.sessionId ||
      (event.intentId && event.intentId !== job.intentId) ||
      !receipts.has(event.type) ||
      (event.type === 'execution.queued' && !job.receiptLog) ||
      index.has(event.id)
    )
      continue
    index.set(event.id, current.length)
    current.push({ event, job })
  }
  const archived: { seq: number; item: Item }[] = []
  const anchors: { seq: number; row: number }[] = []
  for (const job of jobs.values()) {
    const log = recordedFor(job)
    if (!log) continue
    for (const [i, entry] of log.items.entries()) {
      if (
        typeof entry?.id !== 'string' ||
        !entry.id ||
        !receipts.has(entry.type) ||
        !Number.isFinite(entry.time) ||
        !Number.isSafeInteger(entry.seq) ||
        entry.seq < 1 ||
        !Number.isSafeInteger(entry.attempts) ||
        entry.attempts < 0
      )
        continue
      const { id, type, time, seq, attempts } = entry
      const row = index.get(id)
      const gap = entry.gap && !index.has(entry.gap)
      if (row !== undefined) {
        const original = current[row]
        if (original.job !== job || original.event.type !== type) continue
        if (gap) {
          // The event window can begin *inside* a compacted run. In that
          // case break timing at the first surviving receipt of this task.
          const from = (index.get(log.items[i - 1]?.id) ?? -1) + 1
          const resumed = current.find((item, n) => n >= from && item.job === job)
          if (resumed) resumed.gap = true
          else original.gap = true
        }
        anchors.push({ seq, row })
        continue
      }
      const event: ReceiptEvent = {
        id,
        type,
        time,
        taskId: job.id,
        intentId: job.intentId,
        sessionId: job.sessionId,
        data: { attempts },
      }
      archived.push({
        seq,
        item: {
          job,
          event,
          saved: true,
          ...(entry === log.items[0] && { initial: true as const }),
          ...(gap && { gap: true as const }),
        },
      })
    }
  }
  if (!archived.length) return current
  // Normal rotation removes a prefix. Exported partial traces may also
  // have holes. Anchor each restored item after the last surviving receipt.
  anchors.sort((a, b) => a.seq - b.seq)
  const result: Item[] = []
  const seen = new Set<string>()
  let next = 0
  let anchor = 0
  for (const { seq, item } of archived.sort((a, b) => a.seq - b.seq)) {
    if (seen.has(item.event.id)) continue
    seen.add(item.event.id)
    while (anchor < anchors.length && anchors[anchor].seq < seq) {
      const row = anchors[anchor++].row
      while (next <= row) result.push(current[next++])
    }
    if (next) item.after = current[next - 1].event.id
    result.push(item)
  }
  return result.concat(current.slice(next))
}
