import { feeDecisionText } from './feeDecision.ts'
import type { Intent, Session, Task } from './shared.ts'
import { indexSession, requestLinks } from './requestHistory.ts'

type Operation = NonNullable<Task['orderOperation']>
export type Attempt = { owner: Intent; operation: Operation; task: Task }

export function attemptOperation(task: Task): Operation | undefined {
  const id = task.orderOperation ?? task.capabilityId
  if (id === 'order.refund' || id === 'order.cancel' || id === 'order.address') return id
}

// A client cannot attest that the server read its own journal. Nor can it
// substitute an out-of-band result for a required lookup before a write.
export function canReportOrderReceipt(task: Task, owner: Intent | undefined, tasks: readonly Task[]) {
  if (owner?.inquiryFor || task.inquiryScope) return false
  if (task.capabilityId !== 'order.query') return true
  if (!owner || owner.id !== task.intentId) return false
  const siblings = tasks.filter((t) => t.sessionId === task.sessionId && t.intentId === owner.id)
  const writes = siblings.filter(attemptOperation)
  if (!writes.length) return !owner.orderAttempt
  if (writes.length !== 1 || (owner.orderAttempt && owner.orderAttempt.taskId !== writes[0].id)) return false
  // A trailing lookup is not a prerequisite. Prove ordering from the
  // recorded edges, independent of newest-first or display ordering.
  const byId = new Map(siblings.map((t) => [t.id, t]))
  if (byId.size !== siblings.length) return false
  let at = task
  for (let n = 0; n < siblings.length && typeof at.dependsOn === 'string'; n++) {
    const prev = byId.get(at.dependsOn)
    if (!prev) return false
    if (prev === writes[0]) return true
    at = prev
  }
  return false
}

// Order by the original application turns, never the current queue or
// the current configuration. A broken link invalidates the selection:
// skipping it would renumber every subsequent application in that scope.
export function orderAttempts(
  session: Session,
  tasks: readonly Task[],
  scope: { orderId?: string; operation?: Operation; before?: Intent },
): Attempt[] | undefined {
  const { orderId, operation, before } = scope
  const index = indexSession(session)
  const end = before ? index.intents.get(before.id) : session.intents.length
  const question = before ? before.messageId && index.messages.get(before.messageId) : session.messages.length
  if (
    end === undefined ||
    end < 0 ||
    typeof question !== 'number' ||
    question < 0 ||
    (before && !requestLinks(session, before, index))
  )
    return
  const ids = new Set<string>()
  const duplicate = new Set<string>()
  const otherAction = new Set<string>()
  const byOwner = new Map<string, Task>()
  for (const task of tasks) {
    if (ids.has(task.id)) duplicate.add(task.id)
    ids.add(task.id)
    if (task.sessionId !== session.id) continue
    const action = attemptOperation(task)
    if (!action) continue
    const at = index.intents.get(task.intentId)
    if (at !== undefined && at >= end) continue
    const owner = at === undefined ? undefined : session.intents[at]
    if (orderId && task.input.orderId !== orderId && owner?.entities.orderId !== orderId) continue
    if (operation && operation !== action && operation !== owner?.orderAttempt?.operation) {
      if (byOwner.has(task.intentId)) return
      otherAction.add(task.intentId)
      continue
    }
    if (
      !owner ||
      !task.id ||
      !task.intentId ||
      owner.inquiryFor ||
      owner.orderAttemptAbsent ||
      otherAction.has(task.intentId) ||
      byOwner.has(task.intentId) ||
      !!session.simulation?.sandbox !== !!task.sandbox ||
      (task.agentId && task.agentId !== session.agentId) ||
      task.input.intent !== owner.type ||
      !owner.entities.orderId ||
      task.input.orderId !== owner.entities.orderId ||
      (action === 'order.address' &&
        (!owner.entities.address || owner.entities.address !== task.input.address))
    )
      return
    byOwner.set(task.intentId, task)
  }
  const rows: Attempt[] = []
  const positions = new Map<string, number>()
  let latest = -1
  for (let n = 0; n < end; n++) {
    const owner = session.intents[n]
    if (orderId && owner.entities.orderId !== orderId) continue
    const task = byOwner.get(owner.id)
    const ref = owner.orderAttempt
    if (owner.orderHistoryGap && (!operation || !ref || ref.operation === operation)) return
    if (!task) {
      if (ref && (!operation || ref.operation === operation)) return
      if (otherAction.has(owner.id)) continue
      // Legacy completed or withdrawn writes with no execution record
      // are gaps, not missing slots or a read-only route through the DSL.
      if (
        !ref &&
        owner.orderAttemptAbsent !== true &&
        owner.entities.orderId &&
        !owner.reason &&
        owner.capabilityId &&
        !owner.inquiryFor &&
        !/^(?:order\.query|logistics\.|knowledge\.|human\.)/.test(owner.capabilityId) &&
        (!operation || owner.type === operation || !owner.type.startsWith('order.')) &&
        ['completed', 'waiting_approval', 'uncertain', 'partial', 'cancelled'].includes(owner.status) &&
        (owner.risk === 'high' || owner.type === operation)
      )
        return
      continue
    }
    const action = attemptOperation(task)
    const origin = owner.messageId && index.messages.get(owner.messageId)
    const key = JSON.stringify([action, owner.entities.orderId])
    const ordinal = (positions.get(key) ?? 0) + 1
    positions.set(key, ordinal)
    if (
      !action ||
      duplicate.has(task.id) ||
      typeof origin !== 'number' ||
      origin < latest ||
      (origin === latest &&
        !(
          owner.feeDecision &&
          rows.at(-1)?.owner.feeDecision &&
          rows.at(-1)?.owner.entities.orderId !== owner.entities.orderId
        )) ||
      (owner.feeDecision &&
        (!ref ||
          !owner.feeQuote ||
          feeDecisionText(session.messages[origin].text, owner.entities.orderId) !== task.input.text)) ||
      origin >= question ||
      !requestLinks(session, owner, index) ||
      (!ref &&
        typeof task.input.text === 'string' &&
        !session.messages[origin].text.trim().includes(task.input.text.trim())) ||
      (ref &&
        (ref.ordinal !== ordinal ||
          ref.taskId !== task.id ||
          ref.operation !== action ||
          session.messages[origin].turnId !== owner.messageId ||
          (ref.completeInput &&
            (typeof task.input.text !== 'string' ||
              session.messages[origin].text.trim() !== task.input.text.trim())) ||
          ref.capabilityId !== task.capabilityId ||
          ref.ruleId !== owner.ruleId ||
          ref.messageId !== owner.messageId ||
          task.agentId !== session.agentId))
    )
      return
    latest = origin
    rows.push({ owner, operation: action, task })
  }
  return rows
}

// This validates identity only, not authorization or delivery. In
// particular it must not substitute a task's current status for the
// receipt that was originally displayed.
export function inquiryTaskFor(session: Session, intent: Intent, tasks: readonly Task[]) {
  const {
    inquiryFor,
    inquiryIntentId,
    inquiryTaskId,
    inquiryRuleId,
    inquiryOrdinal,
    entities: { orderId, address },
  } = intent
  if (
    !orderId ||
    !inquiryFor ||
    !inquiryIntentId ||
    intent.status !== 'completed' ||
    intent.type !== 'order.query' ||
    (intent.inquiryResult !== undefined && intent.inquiryResult !== 'linked')
  )
    return
  const candidates = orderAttempts(session, tasks, { before: intent, orderId, operation: inquiryFor })
  if (!candidates) return
  const rows = inquiryRuleId ? candidates.filter((row) => row.owner.ruleId === inquiryRuleId) : candidates
  const selected = rows.find((row) => row.owner.id === inquiryIntentId)
  if (
    !selected ||
    (inquiryTaskId !== undefined && selected.task.id !== inquiryTaskId) ||
    (selected.owner.orderAttempt && !inquiryTaskId) ||
    (inquiryOrdinal !== undefined &&
      (!Number.isSafeInteger(inquiryOrdinal) || rows[inquiryOrdinal - 1] !== selected)) ||
    (inquiryFor === 'order.address' && address && address !== selected.task.input.address)
  )
    return
  return selected.task
}
