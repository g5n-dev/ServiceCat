import { createHash } from 'node:crypto'
import { inScope } from './brief.ts'
import { keywordScore } from '../intentTerms.ts'
import { previousInput, repeatsInquiry, resumeKind } from './turnResume.ts'
import { orderAttempts, inquiryTaskFor, type Attempt } from '../receiptHistory.ts'
import { aliasConflict, correctedNumber, receiptOrdinal, namedAttempts } from './receiptSelection.ts'
import { orderReference } from './orderReference.ts'
import { indexSession, requestLinks } from '../requestHistory.ts'
import type { Agent, Intent, Session, State, Task } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
import { topicTaskAllowed } from './topic.ts'
import { ruleOperation } from './orderInquiry.ts'

const query = 'order.query'
export const unavailableInquiry = '当前无法查询这项订单操作的记录，请联系人工客服核实。'
const label = { 'order.refund': '退款', 'order.cancel': '取消订单', 'order.address': '修改收货地址' }

function namedProviders(state: State, intent: Intent, source: string) {
  const lower = source.toLowerCase()
  return state.rules.filter(
    (rule) =>
      rule.type !== intent.inquiryFor &&
      keywordScore(lower, rule.keywords) &&
      ruleOperation(rule, state.rules) === intent.inquiryFor,
  )
}

// Pin only the question and the ordering of its candidates. No outcome
// is read here. Approvals and reconciliations can change the answer, but
// editing a provider keyword must not silently point at a different job.
export function inquiryScope(
  state: State,
  session: Session,
  intent: Intent,
  lookup: (session: Session, owner: Intent, operation: string) => Task | undefined,
  clause?: string,
) {
  const anchor = session.intents.indexOf(intent)
  const links = requestLinks(session, intent)
  const source = links && (links.length > 1 ? links[0].message.text : clause || links[0].message.text)
  const providers = source && namedProviders(state, intent, source).map((rule) => rule.id)
  const candidates = []
  for (let n = 0; n < anchor; n++) {
    const owner = session.intents[n]
    if (owner.entities.orderId !== intent.entities.orderId || owner.inquiryFor) continue
    const attempt = intent.inquiryFor && lookup(session, owner, intent.inquiryFor)
    if (attempt)
      candidates.push([
        owner.id,
        owner.messageId,
        owner.ruleId,
        owner.type,
        owner.entities.address,
        attempt.id,
        attempt.capabilityId,
      ])
  }
  const scope = [
    session.id,
    intent.id,
    intent.inquiryFor,
    intent.entities.orderId,
    intent.entities.address,
    clause,
    links?.map(({ message }) => [message.id, message.text]),
    providers,
    candidates,
  ]
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

// A status question is authorized by the same rule, DSL path, confidence,
// agent and policy as an order read. It reads a journal, never the order
// book. A reply, unrelated capability or wildcard model is not a read grant.
export function prepareInquiry(state: State, plan: Plan) {
  const { intent, calls } = plan
  if (!intent.inquiryFor || intent.type !== query) return
  const gate = calls[0]
  plan.handoff = plan.reply = plan.model = undefined
  delete plan.externalOrder
  if (intent.status === 'missing') {
    intent.inquiryResult = 'missing_order'
    return
  }
  if (
    intent.status !== 'matched' ||
    !intent.entities.orderId ||
    calls.length !== 1 ||
    gate.id !== query ||
    !state.capabilities.some((c) => c.id === query && c.kind === 'builtin' && c.enabled)
  ) {
    intent.status = 'blocked'
    intent.inquiryResult = 'unavailable'
    intent.reason ??= '操作记录查询需要独立的内置订单查询步骤。'
    if (plan.steps.at(-1) !== intent.reason) plan.steps.push(intent.reason)
    plan.calls = []
    plan.waitMs = 0
    intent.capabilityId = undefined
    return
  }
  plan.steps.push('查询本会话的' + label[intent.inquiryFor] + '记录')
  // Never erase approval or timing requirements. A gated read is executed
  // by the scheduler so that the same review and restart rules apply.
  if (gate.approval || gate.waitMs) return
  plan.calls = []
  intent.capabilityId = undefined
}

// Resolve only at delivery (or the approved read's transaction). A later
// request cannot appear in an earlier query while it waits for approval.
export function readInquiry(
  state: State,
  session: Session,
  intent: Intent,
  tasks: readonly Task[],
  receipt: (task: Task) => string,
  approved = false,
  clause?: string,
) {
  const operation = intent.inquiryFor
  const { orderId, address } = intent.entities
  const agent = state.agents.find((a) => a.id === session.agentId)
  const deny = (reason: string) => {
    delete intent.inquiryRuleId
    intent.inquiryResult = 'unavailable'
    intent.reason = reason
    return unavailableInquiry
  }
  delete intent.inquiryIntentId
  delete intent.inquiryTaskId
  delete intent.inquiryRuleId
  delete intent.inquiryOrdinal
  const policy = state.policy
  if (
    !agent?.enabled ||
    !operation ||
    !orderId ||
    !inScope(session.brief, intent, query) ||
    (!approved && session.brief?.reviewAll) ||
    intent.confidence < (session.brief?.minConfidence ?? 0) ||
    intent.type !== query ||
    !state.rules.some(
      (r) => r.id === intent.ruleId && r.enabled && r.type === query && r.capabilityId === query,
    ) ||
    !agent.capabilityIds.includes(query) ||
    !state.capabilities.some(
      (c) => c.id === query && c.kind === 'builtin' && c.enabled && (approved || c.risk === 'low'),
    ) ||
    ((!policy.agentId || policy.agentId === agent.id) &&
      ((!approved && policy.approval === 'all') || intent.confidence < policy.minConfidence)) ||
    !topicTaskAllowed(state, agent, intent, query)
  )
    return deny('订单记录的查询授权已变更。')
  const index = indexSession(session)
  const at = index.intents.get(intent.id)
  const question = intent.messageId && index.messages.get(intent.messageId)
  const links = requestLinks(session, intent, index)
  if (at === undefined || at < 0 || typeof question !== 'number' || !links?.length)
    return deny('订单查询缺少有效的会话来源。')
  const rows = orderAttempts(session, tasks, { orderId, operation, before: intent })
  if (!rows) return deny('原订单操作的来源已失效。')
  const source = links.length > 1 ? links[0].message.text : clause || links[0].message.text
  const prior = repeatedRead(session, question, intent)
  if (prior === null) return deny('无法唯一确定原查询。')
  const position = receiptOrdinal(source)
  if (position === 'ambiguous') return deny('无法唯一确定申请序号。')
  const ordinal = prior?.inquiryOrdinal ?? position
  const selected = selectReceipt(state, intent, source, rows, prior, session, position, tasks)
  if (selected === null) return deny('无法唯一确定原申请。')
  const numbered = typeof ordinal === 'number' && Number.isSafeInteger(ordinal) && ordinal > 0
  const prefix = numbered ? '第' + ordinal + '笔申请 · ' : ''
  if (selected) {
    const { owner, task } = selected
    if (owner.topicClosed || !authorizedSource(state, agent, owner, task, operation))
      return deny('原订单操作的授权或来源已失效。')
    if (numbered) intent.inquiryOrdinal = ordinal
    if (
      operation === 'order.address' &&
      address &&
      (address !== task.input.address || address !== owner.entities.address)
    ) {
      intent.inquiryResult = 'address_mismatch'
      return prefix + '订单 ' + orderId + ' 的改址记录与所问地址不一致，请联系人工核实。'
    }
    intent.inquiryResult = 'linked'
    intent.inquiryIntentId = owner.id
    intent.inquiryTaskId = task.id
    const answer = receipt(task)
    return (
      prefix +
      (answer.includes(orderId) ? answer : '订单 ' + orderId + ' 的' + label[operation] + ' · ' + answer)
    )
  }
  intent.inquiryResult = 'not_found'
  if (numbered) {
    intent.inquiryOrdinal = ordinal
    return (
      '本次会话中没有找到订单 ' +
      orderId +
      ' 的第' +
      ordinal +
      '笔' +
      label[operation] +
      '申请，请核对申请顺序或联系人工客服。'
    )
  }
  return (
    '本次会话中没有找到订单 ' +
    orderId +
    ' 的' +
    label[operation] +
    '记录，无法确认办理结果。请核对订单号或联系人工客服。'
  )
}

export function authorizedSource(state: State, agent: Agent, owner: Intent, task: Task, operation: string) {
  const rule = state.rules.find((r) => r.id === owner.ruleId && r.enabled && r.type === owner.type)
  return (
    !!rule &&
    ruleOperation(rule, state.rules) === operation &&
    task.agentId === agent.id &&
    task.input.intent === owner.type &&
    (task.orderOperation ?? task.capabilityId) === operation &&
    agent.capabilityIds.includes(task.capabilityId) &&
    state.capabilities.some(
      (c) => c.enabled && c.id === task.capabilityId && (c.kind === 'builtin' || task.orderOperation),
    ) &&
    topicTaskAllowed(state, agent, owner, task.capabilityId)
  )
}

// Repeating a result asks for the original application again. The caller
// verifies its current permissions and reads its current execution status.
// Never copy the old answer, nor fall back to another attempt on failure.
function repeatedRead(session: Session, question: number, intent: Intent) {
  const previous = previousInput(session, question)
  if (!previous) return
  const choice = previous.caseInfo?.orderClarification
  const text = session.messages[question].text
  const selecting = choice?.kind === 'repeat' && (orderReference(text).slotOnly || correctedNumber(text))
  if (!selecting && !repeatsInquiry(text, resumeKind(text))) return
  const options = session.intents.filter((item) =>
    selecting ? choice.intentIds?.includes(item.id) : item.messageId === previous.id,
  )
  const matches = options.filter(
    (item) =>
      item.inquiryFor === intent.inquiryFor &&
      item.entities.orderId === intent.entities.orderId &&
      item.status === 'completed' &&
      !item.topicClosed,
  )
  return matches.length === 1 ? matches[0] : null
}

// Candidates are in application order, not the order of approvals or
// completion. A missing attempt never wraps around to the most recent one.
function selectReceipt(
  state: State,
  intent: Intent,
  source: string,
  rows: Attempt[],
  prior: Intent | undefined,
  session: Session,
  position: number | 'last' | undefined,
  tasks: readonly Task[],
) {
  if (prior) {
    if (!requestLinks(session, prior) || session.intents.indexOf(prior) >= session.intents.indexOf(intent))
      return null
    if (prior.inquiryResult === 'not_found') return
    if (prior.inquiryResult === 'linked') {
      const task = inquiryTaskFor(session, prior, tasks)
      if (!task) return null
      if (prior.inquiryRuleId) intent.inquiryRuleId = prior.inquiryRuleId
      return rows.find((row) => row.task === task) ?? null
    }
    if (prior.inquiryResult !== 'address_mismatch') return null
    position = prior.inquiryOrdinal
  }
  const aliases = namedProviders(state, intent, source)
  if (aliases.length > 1) return null
  const [alias] = aliases
  if (aliasConflict(session, source, alias, intent.entities.orderId, intent)) return null
  // Keep provider synonyms for a standard request. Once the provider
  // itself has an application, a named query must bind to its own rule.
  if (alias) {
    if (!alias.enabled) return null
    const own = namedAttempts(session, rows, alias)
    if (!own) return null
    if (own.length || rows.some(({ owner }) => owner.type !== intent.inquiryFor)) {
      intent.inquiryRuleId = alias.id
      rows = own
    }
  }
  if (typeof position === 'number') return rows[position - 1]
  return rows.at(-1)
}
