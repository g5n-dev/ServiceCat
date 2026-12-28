import type { Intent, Session, Task } from './shared.ts'
import { endsFeeTopic } from './turnHistory.ts'

export type LookupRecord = {
  task?: Task
  follow?: boolean
  unverified?: boolean
  context?: { original: string; query: string }
}

// Preserve ambiguity. Picking the last occurrence of an ID would silently
// attach the lookup to a different request after a partial history repair.
function addUnique<T>(index: Map<string, T | undefined>, key: string, value: T) {
  index.set(key, index.has(key) ? undefined : value)
}

export function lookupHistory(session: Session, tasks: readonly Task[], dispatch?: Task) {
  const records = new Map<string, LookupRecord>()
  if (session.demo || session.sandbox || session.simulation) return records
  if (
    !session.messages.some((m) => m.source) &&
    !session.intents.some((i) => i.feeFollowUp || i.feeFollowUpText)
  )
    return records
  const owners = new Map<string, Intent | undefined>()
  const single = new Map<string, Intent | undefined>()
  for (const i of session.intents) {
    addUnique(owners, i.id, i)
    if (!i.messageId) continue
    addUnique(single, i.messageId, i)
    const follow = !!(i.feeFollowUp || i.feeFollowUpText)
    if (follow || i.feeContext) records.set(i.messageId, { follow, unverified: true })
  }

  const jobs = new Map<string, Task | undefined>()
  const counts = new Map<string, number>()
  for (const task of tasks) {
    if (task.sessionId !== session.id || task.capabilityId !== 'knowledge.query') continue
    counts.set(task.id, 0)
    const owner = owners.get(task.intentId)
    if (owner?.messageId) addUnique(jobs, owner.messageId, task)
  }
  if (!jobs.size) return records
  for (const task of tasks) {
    const count = counts.get(task.id)
    if (count !== undefined) counts.set(task.id, count + 1)
  }

  const messages = new Set<string>()
  const repeated = new Set<string>()
  for (const message of session.messages) {
    if (messages.has(message.id)) repeated.add(message.id)
    messages.add(message.id)
  }

  // Only the immediately preceding verified question can supply context.
  // Folding the transcript once also invalidates descendants of a missing
  // root without re-walking their entire ancestry for every rendered reply.
  let prior: { id: string; service: string } | undefined
  for (const m of session.messages) {
    const info = m.caseInfo
    if (info?.humanOnly || info?.aiResumed || endsFeeTopic(m)) prior = undefined
    if (m.role !== 'user' || m.phoneControl || info?.backchannel || info?.playbackPause) continue
    const previous = prior
    prior = undefined
    const job = jobs.get(m.id)
    if (
      !job ||
      job.sandbox ||
      counts.get(job.id) !== 1 ||
      repeated.has(m.id) ||
      (job.agentId && job.agentId !== session.agentId) ||
      (m.turnId && m.turnId !== m.id)
    )
      continue
    const record = records.get(m.id) ?? {}
    record.task = job
    records.set(m.id, record)
    const owner = single.get(m.id)
    const scope = owner?.feeContext
    if (
      !scope ||
      !owner ||
      owner.type !== 'knowledge.query' ||
      owner.capabilityId !== 'knowledge.query' ||
      job.agentId !== session.agentId ||
      job.input?.intent !== owner.type ||
      info?.humanOnly ||
      info?.continuedFrom ||
      m.attachments?.length ||
      m.streaming ||
      // Only the task being dispatched can be queued. Its ancestors
      // must still be individually verifiable when the approval runs.
      (job.status !== 'completed' &&
        job.status !== 'waiting_approval' &&
        !(job === dispatch && job.status === 'queued'))
    )
      continue
    const follow = owner.feeFollowUp
    if (record.follow) {
      if (
        !follow ||
        !previous ||
        previous.id !== follow.messageId ||
        previous.service !== scope.service ||
        !m.text ||
        owner.feeFollowUpText !== m.text ||
        typeof follow.query !== 'string' ||
        !follow.query.trim() ||
        follow.query.length > 500 ||
        follow.query !== job.input?.text ||
        follow.query !==
          [scope.place, scope.channel, scope.product, scope.audience, scope.service, '手续费'].join('')
      )
        continue
      record.context = { original: m.text, query: follow.query }
    } else if (!m.text || m.text !== job.input?.text) continue
    record.unverified = false
    prior = { id: m.id, service: scope.service }
  }
  return records
}
