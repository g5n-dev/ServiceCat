import type { EventRecord, Intent, Task } from '../shared.ts'
import type { Step } from './dialogueTimeline.ts'
import { receipts, jobReceipts, type ReceiptEvent } from '../jobReceipts.ts'

export type Scheduled = {
  intent: Intent
  rank?: number
  priority?: number
  parent?: Scheduled
  depth: number
  status: string
  // First actual dispatch of this intent, even for a multi-step flow or retry.
  dispatch?: { order: number; key: string }
  recognition?: string
  // Only a matching receipt or the original missing/blocked decision can
  // explain a wait. Never point at a later event just because it is newer.
  checkpoint?: string
}

type Source = {
  sessionId: string
  messageId: string
  intents: Intent[]
  jobs: Task[]
  events: EventRecord[]
}
type Cursor = { steps: Step[]; through: Step }
const statusByReceipt: Record<string, string> = {
  dispatched: 'running',
  approved: 'approved',
  retrying: 'queued',
  approval_invalidated: 'waiting_approval',
  cancellation_unavailable: 'withdrawal',
  receipt_withdrawal_requested: 'withdrawal',
  receipt_reported: 'uncertain',
  receipt_rejected: 'uncertain',
  receipt_accepted: 'verified',
  reconciled: 'verified',
}
const stopping = new Set([
  'blocked',
  'cancelled',
  'failed',
  'uncertain',
  'withdrawal',
  'interrupted',
  'unavailable',
])
function summary(statuses: string[], fallback: string) {
  if (!statuses.length) return fallback
  if (statuses.every((s) => s === 'completed')) return 'completed'
  for (const name of [
    'withdrawal',
    'uncertain',
    'failed',
    'cancelled',
    'paused',
    'running',
    'waiting_approval',
    'approved',
    'queued',
    'verified',
  ]) {
    if (statuses.includes(name)) return name
  }
  return 'recognized'
}

// The plan comes from the submitted turn, never today's rule priorities.
// At a replay cursor, use only the prefix of the original (unfiltered) steps.
// In particular, Task.status, attempts and Intent.status can be from the future.
export function intentSchedule(source: Source, cursor?: Cursor) {
  const { sessionId, messageId } = source
  const plans = source.intents.filter((i) => i.messageId === messageId)
  const local = new Map(plans.map((i) => [i.id, i]))
  const jobs = new Map(
    source.jobs.filter((j) => j.sessionId === sessionId && local.has(j.intentId)).map((j) => [j.id, j]),
  )
  const byActor = new Map<string, Task[]>()
  for (const job of jobs.values()) {
    const group = byActor.get(job.intentId) ?? []
    group.push(job)
    byActor.set(job.intentId, group)
  }
  const recognition = new Map<string, string>()
  const statuses = new Map<string, string>()
  const latest = new Map<string, { status: string; key: string }>()
  const policies = new Map<string, string>()
  const dispatched = new Map<string, NonNullable<Scheduled['dispatch']>>()
  const started = new Set<string>()
  let incomplete = false

  function observe(e: ReceiptEvent) {
    if (e.sessionId !== sessionId) return
    if (e.type === 'intent.recognized' && e.intentId && local.has(e.intentId))
      recognition.set(e.intentId, e.id)
    const job = e.taskId && jobs.get(e.taskId)
    if (!job || (e.intentId && e.intentId !== job.intentId) || !receipts.has(e.type)) return
    if (e.type === 'execution.dependency_ready') return
    const key = e.type.slice('execution.'.length)
    if (key === 'dispatched') {
      if (!started.has(job.id) && Number(e.data.attempts) > 1) incomplete = true
      started.add(job.id)
      if (!dispatched.has(job.intentId))
        dispatched.set(job.intentId, { order: dispatched.size + 1, key: e.id })
    } else if (Number(e.data.attempts) > 0 && !started.has(job.id)) incomplete = true
    const status = statusByReceipt[key] ?? key
    statuses.set(job.id, status)
    latest.set(job.id, { status, key: e.id })
  }
  if (cursor) {
    let found = false
    for (const s of cursor.steps) {
      if (s.turn.session.id !== sessionId || s.turn.input.id !== messageId) continue
      if (s.stage === 'intent' && s.actor && local.has(s.actor)) {
        recognition.set(s.actor, s.key)
        if (s.decision) policies.set(s.actor, s.decision)
      }
      if (s.event) observe(s.event)
      else if (s.stage === 'tool' && s.partial && s.job && jobs.get(s.job.id)?.intentId === s.actor) {
        statuses.set(s.job.id, s.job.status)
        if (s.job.attempts && !started.has(s.job.id)) incomplete = true
      }
      if (s === cursor.through) {
        found = true
        break
      }
    }
    if (!found) return { rows: [] as Scheduled[], ranked: false, incomplete: false }
  } else {
    for (const e of source.events) if (e.type === 'intent.recognized') observe(e)
    for (const { event } of jobReceipts(jobs, source.events)) observe(event)
    for (const job of jobs.values()) {
      if (job.attempts > 0 && !started.has(job.id)) incomplete = true
      const seen = statuses.get(job.id)
      if (seen !== 'withdrawal' && seen !== 'uncertain') statuses.set(job.id, job.status)
    }
  }
  const visible = cursor ? plans.filter((i) => recognition.has(i.id)) : plans
  const ranked =
    visible.every((i) => Number.isSafeInteger(i.rank) && i.rank! > 0) &&
    new Set(visible.map((i) => i.rank)).size === visible.length
  if (ranked) visible.sort((a, b) => a.rank! - b.rank!)
  const rows: Scheduled[] = []
  const placed = new Map<string, Scheduled>()
  for (const intent of visible) {
    const id = intent.id
    const parent = intent.parentIntentId ? placed.get(intent.parentIntentId) : undefined
    const records = byActor.get(id) ?? []
    const progress = records.map((j) => statuses.get(j.id) ?? 'pending')
    const initial =
      intent.wasMissing || intent.missingSlot
        ? 'missing'
        : policies.get(id) === 'blocked'
          ? 'blocked'
          : intent.type === 'unknown'
            ? 'unknown'
            : 'recognized'
    let status = cursor
      ? summary(progress, initial)
      : records.some((j) => ['withdrawal', 'uncertain'].includes(statuses.get(j.id) ?? '')) ||
          intent.status === 'executing'
        ? summary(progress, intent.status)
        : intent.status
    if (
      !dispatched.has(id) &&
      ['queued', 'recognized', 'matched', 'executing', 'missing'].includes(status) &&
      parent &&
      parent.status !== 'completed'
    ) {
      status = stopping.has(parent.status) ? 'unavailable' : 'dependent'
    }
    const origin = recognition.get(id)
    const checkpoint =
      status === 'blocked' || status === 'missing'
        ? origin
        : records.map((job) => latest.get(job.id)).find((item) => item?.status === status)?.key
    const row: Scheduled = {
      intent,
      status,
      parent,
      depth: parent ? parent.depth + 1 : 0,
      rank: ranked ? intent.rank : undefined,
      priority: Number.isSafeInteger(intent.priority) ? intent.priority : undefined,
      dispatch: dispatched.get(id),
      recognition: origin,
      checkpoint,
    }
    placed.set(id, row)
    rows.push(row)
  }
  return { rows, ranked, incomplete }
}
export type Schedule = ReturnType<typeof intentSchedule>

// Follow real parent links only. Never present a sibling's approval as
// the reason for a wait. Prefer the selected branch when several are open.
export function waitReason(rows: Scheduled[], selected?: string) {
  const waiting = (row: Scheduled) => row.status === 'dependent' || row.status === 'unavailable'
  const blocked = rows.filter(waiting)
  const child =
    blocked.find((row) => row.intent.id === selected) ??
    blocked.find((row) => row.parent?.intent.id === selected) ??
    (blocked.length === 1 ? blocked[0] : undefined)
  if (!child) return
  let cause = child.parent
  // Parents were placed before all their children, so the walk always ends.
  while (cause && waiting(cause)) cause = cause.parent
  if (!cause?.checkpoint || cause.status === 'completed') return
  return { child, cause, key: cause.checkpoint }
}

// Index once per session. Single-intent messages do not get a second
// inspector, and large histories never scan all tasks once per bubble.
export function liveSchedules(
  byTurn: Map<string, Intent[]>,
  sessionId: string,
  state: Pick<Source, 'events'> & { tasks: Task[] },
) {
  const grouped = new Map<string, Source>()
  const owners = new Map<string, Source>()
  for (const [messageId, intents] of byTurn) {
    if (intents.length < 2) continue
    const source: Source = { sessionId, messageId, intents, jobs: [], events: [] }
    grouped.set(messageId, source)
    for (const i of intents) owners.set(i.id, source)
  }
  const tasks = new Map<string, Source>()
  for (const job of state.tasks) {
    if (job.sessionId !== sessionId) continue
    const source = owners.get(job.intentId)
    if (source) {
      source.jobs.push(job)
      tasks.set(job.id, source)
    }
  }
  for (const e of state.events) {
    if (e.sessionId !== sessionId) continue
    const source = e.taskId ? tasks.get(e.taskId) : e.intentId ? owners.get(e.intentId) : undefined
    source?.events.push(e)
  }
  return new Map(Array.from(grouped, ([k, v]) => [k, intentSchedule(v)] as const))
}
