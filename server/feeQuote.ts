import { feeDecisions, refersToQuote } from './feeDecision.ts'
import type { Plan } from './intentPlan.ts'
import { ruleOperation } from './orderInquiry.ts'
import { lookupHistory } from '../lookupHistory.ts'
import { attemptOperation } from '../receiptHistory.ts'
import type { Intent, Message, Session, State, Task } from '../shared.ts'
import { feeContext } from './feeFollowUp.ts'
import { noKnowledgeMatch, resolveAnswer, type KnowledgeSearch } from './knowledgeQuery.ts'
import { confirmsFee } from './orderConsultation.ts'
import { orderReference } from './orderReference.ts'

export const staleQuote =
  '原手续费报价已失效或无法核实，本次未执行变更。请重新查询该订单的费用，确认最新报价后再申请。'
type Link = NonNullable<Intent['feeQuote']>
type Quote = { ref: Link; expiresAt?: number }
const version = /^[a-f0-9]{32}$/

// Most requests need only one match. Scan a few directly before indexing.
const directReads = 3

// Index only this synchronous walk. The first user message, parent intent
// and knowledge task have the same precedence as findIndex/find on the
// original arrays. Evidence verification still rejects duplicate IDs.
class QuoteHistory {
  private readonly session: Session
  private positions?: Map<Intent['messageId'], number>
  private parents?: Map<Intent['messageId'], Intent>
  private roots?: Map<Intent, string | undefined>
  private jobs?: Map<string, Task>
  private replies?: Set<Message['turnId']>
  private messageReads = 0
  private taskReads = 0
  private replyReads = 0

  constructor(session: Session) {
    this.session = session
  }

  position(id: Intent['messageId']) {
    const { messages } = this.session
    if (++this.messageReads <= directReads) return messages.findIndex((m) => m.id === id && m.role === 'user')
    if (!this.positions) {
      const positions = new Map<Intent['messageId'], number>()
      messages.forEach((m, n) => {
        if (m.role === 'user' && !positions.has(m.id)) positions.set(m.id, n)
      })
      this.positions = positions
    }
    return this.positions.get(id) ?? -1
  }

  job(tasks: Task[], intentId: string) {
    const id = this.session.id
    if (++this.taskReads <= directReads)
      return tasks.find(
        (t) => t.sessionId === id && t.intentId === intentId && t.capabilityId === 'knowledge.query',
      )
    if (!this.jobs) {
      this.jobs = new Map()
      for (const t of tasks)
        if (t.sessionId === id && t.capabilityId === 'knowledge.query' && !this.jobs.has(t.intentId))
          this.jobs.set(t.intentId, t)
    }
    return this.jobs.get(intentId)
  }

  answered(id: Intent['messageId']) {
    const { messages } = this.session
    if (++this.replyReads <= directReads)
      return messages.some((m) => m.turnId === id && m.source && !m.interrupted && !m.streaming)
    if (!this.replies) {
      this.replies = new Set()
      for (const m of messages) if (m.source && !m.interrupted && !m.streaming) this.replies.add(m.turnId)
    }
    return this.replies.has(id)
  }

  // An order belongs to the root question, never to a following command.
  // Memoize by object identity. A placeholder on the current path also
  // makes a cycle resolve to no order, without recursion or a depth cap.
  subject(owner: Intent, at?: number) {
    if (!owner.feeFollowUp) return this.orderAt(at ?? this.position(owner.messageId))
    if (!this.parents) {
      this.parents = new Map()
      for (const i of this.session.intents)
        if (!this.parents.has(i.messageId)) this.parents.set(i.messageId, i)
    }
    const roots = (this.roots ??= new Map())
    if (roots.has(owner)) return roots.get(owner)
    const path: Intent[] = []
    let root = owner
    let order: string | undefined
    while (true) {
      if (roots.has(root)) {
        order = roots.get(root)
        break
      }
      if (!root.feeFollowUp) {
        order = this.orderAt(this.position(root.messageId))
        break
      }
      path.push(root)
      roots.set(root, undefined)
      const parent = this.parents.get(root.feeFollowUp.messageId)
      if (!parent?.feeContext || parent.feeContext.service !== owner.feeContext?.service) break
      root = parent
    }
    for (const i of path) roots.set(i, order)
    return order
  }

  private orderAt(at: number) {
    const message = this.session.messages[at]
    if (!message) return
    const ref = orderReference(message.text)
    if (!ref.ambiguous && ref.ids.length === 1) return ref.ids[0]
  }
}

// Two live approvals need independent historical answers. A quote that
// has since expired can be identified and refused separately; no answer
// at all leaves the proposed pair ambiguous.
export function quotedOrder(session: Session, orderId: string, operation: string) {
  const service =
    operation === 'order.refund' ? '退款' : operation === 'order.cancel' ? '取消订单' : undefined
  if (!service) return false
  const history = new QuoteHistory(session)
  return session.intents.some(
    (i) =>
      i.feeContext?.service === service && history.subject(i) === orderId && history.answered(i.messageId),
  )
}

function verify(
  state: State,
  session: Session,
  owner: Intent,
  at: number,
  before: number,
  search?: KnowledgeSearch,
): Quote | undefined {
  const id = owner.messageId!
  const record = lookupHistory(session, state.tasks).get(id)
  const task = record?.task
  if (
    !search ||
    !task ||
    record?.unverified !== false ||
    task.status !== 'completed' ||
    task.intentId !== owner.id ||
    owner.status !== 'completed' ||
    !state.rules.some(
      (r) =>
        r.enabled &&
        r.id === owner.ruleId &&
        r.type === 'knowledge.query' &&
        r.capabilityId === 'knowledge.query',
    ) ||
    !state.agents.some(
      (a) => a.id === session.agentId && a.enabled && a.capabilityIds.includes('knowledge.query'),
    ) ||
    !state.capabilities.some((c) => c.id === 'knowledge.query' && c.enabled && c.kind === 'builtin')
  )
    return
  const result = task.result as
    | {
        source?: Message['source']
        message?: string
        documentId?: string
        documentRevision?: string
        documentEntityId?: string
      }
    | undefined
  const query = task.input.text
  if (
    !result?.source ||
    !result.message ||
    !result.documentRevision ||
    !version.test(result.documentRevision) ||
    !result.documentEntityId ||
    !version.test(result.documentEntityId) ||
    typeof query !== 'string'
  )
    return
  const replies = session.messages.filter(
    (m, n) =>
      n > at &&
      n < before &&
      m.turnId === id &&
      (m.role === 'assistant' || m.role === 'system') &&
      !!m.source,
  )
  const [reply] = replies
  if (
    replies.length !== 1 ||
    reply.streaming ||
    reply.interrupted ||
    reply.text !== result.message ||
    reply.source?.scope !== result.source.scope ||
    reply.source.title !== result.source.title ||
    session.messages.some((m) => m !== reply && m.id === reply.id)
  )
    return
  const current = feeContext(query, state.rules)
  if (
    !current ||
    !owner.feeContext ||
    current.service !== owner.feeContext.service ||
    current.place !== owner.feeContext.place ||
    current.audience !== owner.feeContext.audience ||
    current.product !== owner.feeContext.product ||
    current.channel !== owner.feeContext.channel
  )
    return
  // Resolve the exact question against both live libraries. Even a
  // surviving revision can cease to be eligible or acquire a conflict.
  const { hit, needsReview } = resolveAnswer(search, query)
  if (
    !hit ||
    needsReview ||
    hit.id !== result.documentId ||
    hit.scope !== result.source.scope ||
    hit.title !== result.source.title ||
    hit.passage !== result.message ||
    hit.entityId !== result.documentEntityId ||
    hit.liveRevision !== result.documentRevision
  )
    return
  return {
    ref: { messageId: id, replyId: reply.id, taskId: task.id, revision: result.documentRevision },
    expiresAt: hit.pauseAt,
  }
}

// Undefined means no matching historical quotation. Invalid evidence
// is distinct: an older or cheaper passage cannot replace the last one.
export function quoteForRequest(
  state: State,
  session: Session,
  before: number,
  operation: string,
  orderId: string | undefined,
  input: string,
  search?: KnowledgeSearch,
): Quote | typeof staleQuote | undefined {
  if (
    !orderId ||
    session.demo ||
    session.sandbox ||
    session.simulation?.sandbox ||
    !confirmsFee(input, state.rules)
  )
    return
  const service =
    operation === 'order.refund' ? '退款' : operation === 'order.cancel' ? '取消订单' : undefined
  if (!service) return
  const history = new QuoteHistory(session)
  let unanswered = false
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const owner = session.intents[n]
    if (!owner.messageId) continue
    if (!owner.feeContext && owner.type === 'knowledge.query') {
      // A combined lookup can produce a single composite reply. Such a
      // price cannot be isolated as the customer's authorization.
      const at = history.position(owner.messageId)
      if (at < 0 || at >= before) continue
      const lookup = history.job(state.tasks, owner.id)
      const query = lookup?.input.text
      if (
        typeof query === 'string' &&
        (lookup?.result as { source?: unknown })?.source &&
        orderReference(query).ids.includes(orderId) &&
        feeContext(query, state.rules)?.service === service
      )
        return staleQuote
      continue
    }
    if (owner.feeContext?.service !== service) continue
    const at = history.position(owner.messageId)
    if (at >= before || history.subject(owner, at) !== orderId) continue
    // An explicit miss is not a quote. If the customer narrowed an
    // earlier answered question, do not fall back to its old scope.
    if (unanswered) return staleQuote
    const job = history.job(state.tasks, owner.id)
    const result = job?.result as
      { source?: unknown; message?: string; documentRevision?: string } | undefined
    if (
      job?.status === 'completed' &&
      !result?.source &&
      !result?.documentRevision &&
      result?.message === noKnowledgeMatch &&
      session.messages.some(
        (m, idx) =>
          idx > at &&
          idx < before &&
          m.turnId === owner.messageId &&
          m.role === 'assistant' &&
          !m.source &&
          m.text === result.message,
      )
    ) {
      unanswered = true
      continue
    }
    return verify(state, session, owner, at, before, search) ?? staleQuote
  }
  if (refersToQuote(input)) return staleQuote
}

function sameQuote(a?: Link, b?: Link) {
  return (
    a === b ||
    !!(
      a &&
      b &&
      a.messageId === b.messageId &&
      a.taskId === b.taskId &&
      a.replyId === b.replyId &&
      a.revision === b.revision
    )
  )
}

export function approvedQuote(
  state: State,
  session: Session,
  owner: Intent,
  task: Task,
  search?: KnowledgeSearch,
) {
  const op = attemptOperation(task)
  const at = session.messages.findIndex((m) => m.role === 'user' && m.id === owner.messageId)
  const raw = session.messages[at]?.text
  const clause =
    owner.feeDecision && raw
      ? feeDecisions(raw, state.rules)?.requests.find((p) => p.orderId === owner.entities.orderId)?.input
      : raw
  if (
    !clause ||
    !op ||
    at < 0 ||
    !owner.feeQuote ||
    owner.id !== task.intentId ||
    session.id !== task.sessionId ||
    !owner.entities.orderId ||
    owner.entities.orderId !== task.input.orderId ||
    task.input.text !== clause
  )
    return
  const live = quoteForRequest(state, session, at, op, owner.entities.orderId, clause, search)
  if (live && live !== staleQuote && sameQuote(live.ref, owner.feeQuote)) return live
}

// Retire only the unexecuted approval whose *own* quotation no
// longer applies. Re-reading the price or repeating a request against
// the same revision keeps the original job and its approval history.
export function replacedQuote(state: State, session: Session, plan: Plan) {
  const next = plan.intent
  if (!next.feeQuote || next.status !== 'matched' || !next.entities.orderId) return
  const op =
    plan.externalOrder?.operation ??
    plan.calls.find((c) => c.id === 'order.refund' || c.id === 'order.cancel')?.id
  if (!op) return
  const jobs = state.tasks.filter(
    (t) =>
      t.sessionId === session.id &&
      t.input.orderId === next.entities.orderId &&
      attemptOperation(t) === op &&
      ['waiting_approval', 'queued', 'running', 'verifying', 'uncertain', 'paused'].includes(t.status),
  )
  const [job] = jobs
  if (jobs.length !== 1 || job.status !== 'waiting_approval' || job.receipt || job.attempts || job.approvedAt)
    return
  const old = session.intents.find((i) => i.id === job.intentId)
  if (
    !old?.feeQuote ||
    old.feeQuote.revision === next.feeQuote.revision ||
    old.orderAttempt?.taskId !== job.id ||
    old.entities.orderId !== next.entities.orderId
  )
    return
  const at = session.messages.findIndex((m) => m.id === old.messageId)
  if (at < 0 || session.messages.findIndex((m) => m.id === next.feeQuote!.replyId) <= at) return
  return old.id
}

// Exact replays must not reinterpret the customer's earlier consent
// using a newly published price. Only a denial crosses into the sandbox,
// never the source passage, approval, connector or task history.
export function invalidHistoricalQuote(
  state: State,
  session: Session,
  messageId: string,
  text: string,
  search?: KnowledgeSearch,
) {
  if (!/费|报价|fee/i.test(text)) return
  const split = feeDecisions(text, state.rules)
  if (!split && !confirmsFee(text, state.rules)) return
  const requests = split?.requests ?? [{ orderId: undefined, input: text }]
  const at = session.messages.findIndex((m) => m.id === messageId && m.role === 'user')
  const invalid = new Set<string>()
  for (const request of requests) {
    const owner = session.intents.find(
      (i) =>
        i.messageId === messageId &&
        i.entities.orderId &&
        (!request.orderId || i.entities.orderId === request.orderId),
    )
    const op = owner && (owner.orderAttempt?.operation ?? ruleOperation(owner, state.rules))
    if (!owner || !op) {
      if (request.orderId) invalid.add(request.orderId)
      continue
    }
    const live = quoteForRequest(state, session, at, op, owner.entities.orderId, request.input, search)
    if (
      at < 0 ||
      live === staleQuote ||
      (split && (!owner.feeDecision || !owner.feeQuote)) ||
      (owner.feeQuote && !sameQuote(owner.feeQuote, live?.ref))
    )
      invalid.add(owner.entities.orderId)
  }
  return split || invalid.size ? invalid : undefined
}
