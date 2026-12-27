import { canReportOrderReceipt, attemptOperation, inquiryTaskFor, orderAttempts } from '../receiptHistory'
import type { Intent, Message, Session, State, Task } from '../shared'
import { lookupHistory } from '../lookupHistory'
import { indexSession, requestLinks } from '../requestHistory'

// Only the browser's immutable snapshots are cacheable. Server validation
// rebuilds its view from the live journal at every dispatch.
const indexes = new WeakMap<Session, ReturnType<typeof indexSession>>()
function lookup(session: Session) {
  let value = indexes.get(session)
  if (!value) {
    value = indexSession(session)
    indexes.set(session, value)
  }
  return value
}

type Entry = { messageId: string; text: string; changed: boolean; mixed: boolean }

export function requestHistory(session: Session, intent: Intent): Entry[] | undefined {
  const index = lookup(session)
  return requestLinks(session, intent, index)?.map(({ intent: item, message }, n, links) => ({
    messageId: message.id,
    text: message.text,
    changed: n > 0 && links[n - 1].intent.entities.shipping_status !== item.entities.shipping_status,
    mixed: index.counts.get(message.id)! > 1,
  }))
}

// undefined denotes a legacy task without a source, null an invalid link.
// An invalid chain cannot supply even a partial navigation or export target.
export function requestSource(task: Task, session?: Session) {
  if (!session || task.sessionId !== session.id) return
  const i = lookup(session).intents.get(task.intentId)
  if (i === undefined) return
  const intent = session.intents[i]
  if (
    !intent ||
    (task.input.intent && task.input.intent !== intent.type) ||
    (intent.entities.orderId && task.input.orderId !== intent.entities.orderId)
  )
    return null
  if (!intent.messageId && !intent.resumesId) return
  const entries = requestHistory(session, intent)
  if (!entries?.length) return null
  return { current: entries.pop()!, prior: entries }
}
export type RequestSource =
  (NonNullable<ReturnType<typeof requestSource>> & { lookupQuery?: string }) | null | undefined

// Approval must show the actual search scope, without treating the short
// follow-up as an executed lookup. Only walk the verified chain for the
// selected task. No customer text is added to the bulk export.
export function approvalSource(
  task: Task,
  session: Session | undefined,
  tasks: readonly Task[],
): { source: RequestSource; unverified?: boolean } {
  const source = requestSource(task, session)
  if (
    !session ||
    session.demo ||
    task.sandbox ||
    task.capabilityId !== 'knowledge.query' ||
    (task.status !== 'waiting_approval' && task.status !== 'completed')
  )
    return { source }
  const index = lookup(session)
  const owner = session.intents[index.intents.get(task.intentId) ?? -1]
  if (!owner?.feeFollowUp && !owner?.feeFollowUpText) return { source }
  const invalid = { source: null, unverified: true }
  if (!source || !owner.feeFollowUp) return invalid
  const history = lookupHistory(session, tasks)
  const record = history.get(source.current.messageId)
  if (!record?.context || record.unverified || record.task?.id !== task.id) return invalid
  const prior: Entry[] = []
  let messageId: string | undefined = owner.feeFollowUp.messageId
  while (messageId) {
    const entry = history.get(messageId)
    const message = session.messages[index.messages.get(messageId) ?? -1]
    if (!message || !entry?.task || entry.unverified || prior.length >= history.size) return invalid
    prior.push({ messageId, text: message.text, mixed: false, changed: false })
    const intent = session.intents[index.intents.get(entry.task.intentId) ?? -1]
    if (!intent) return invalid
    messageId = intent.feeFollowUp?.messageId
  }
  return { source: { current: source.current, prior: prior.reverse(), lookupQuery: record.context.query } }
}

// Keep historical evidence independent of the current grant. Only suppress
// new actions that the workspace snapshot explicitly no longer authorizes.
// Dispatch still owns policy, topic, rule and configuration validation.
export function grantRevoked(state: State, session: Session, capabilityId: string) {
  const agent = state.agents.find((a) => a.id === session.agentId)
  return (
    !agent?.enabled ||
    !agent.capabilityIds.includes(capabilityId) ||
    !state.capabilities.some((c) => c.id === capabilityId && c.enabled)
  )
}

export function approvalIssue(state: State, session: Session | undefined, task: Task) {
  if (task.receipt || task.sandbox || task.status !== 'waiting_approval') return
  if (session && grantRevoked(state, session, task.capabilityId))
    return '能力配置或授权已变更，请核对配置或取消任务。'
  return orderApprovalIssue(state, session, task)
}
export function orderApprovalIssue(state: State, session: Session | undefined, task: Task) {
  if (task.sandbox || task.status !== 'waiting_approval') return
  // A direct task URL must not bypass a broken order association. Older
  // examples without an agent binding predate the application journal.
  const operation = attemptOperation(task)
  const owner = session?.intents.find((i) => i.id === task.intentId)
  if (!operation && owner?.orderAttempt?.taskId !== task.id) return
  if (owner?.orderAttemptAbsent || !operation) return '原请求关联无效，请核对来源会话。'
  const siblings = state.tasks.filter(
    (item) => item.sessionId === task.sessionId && item.intentId === task.intentId,
  )
  if (
    siblings.some(
      (step) =>
        step.receipt && step.capabilityId === 'order.query' && !canReportOrderReceipt(step, owner, siblings),
    )
  )
    return '前置查单缺少系统读取记录，请核实后重新申请。'
  if (!task.agentId && !owner?.orderAttempt) return
  const orderId = task.input.orderId
  if (
    !session ||
    typeof orderId !== 'string' ||
    !orderAttempts(session, state.tasks, { operation, orderId })?.some((row) => row.task === task)
  )
    return '原请求关联无效，请核对来源会话。'
}

export function inquirySource(session: Session, intent: Intent, tasks: readonly Task[]) {
  if (
    intent.status !== 'completed' ||
    session.simulation?.sandbox ||
    (intent.inquiryResult !== undefined && intent.inquiryResult !== 'linked')
  )
    return
  const task = inquiryTaskFor(session, intent, tasks)
  if (!task || task.sandbox || !requestSource(task, session)) return
  return task
}

// An order.query step in a refund flow is not itself a receipt inquiry.
export function taskInquiry(task: Task, session?: Session) {
  if (task.capabilityId !== 'order.query' || !session || session.id !== task.sessionId) return
  const i = lookup(session).intents.get(task.intentId)
  const intent = i === undefined ? undefined : session.intents[i]
  if (
    intent?.type === 'order.query' &&
    intent.inquiryFor &&
    (!task.agentId || task.agentId === session.agentId) &&
    task.input.intent === intent.type &&
    task.input.orderId === intent.entities.orderId
  )
    return intent
}

export function inquiryExport(task: Task, session: Session | undefined, state: State) {
  const intent = taskInquiry(task, session)
  if (
    !session ||
    !intent ||
    task.status !== 'completed' ||
    task.receipt ||
    task.sandbox ||
    !task.attempts ||
    (task.result as { inquiryResult?: string } | undefined)?.inquiryResult !== 'linked' ||
    intent.inquiryResult !== 'linked' ||
    !requestSource(task, session) ||
    grantRevoked(state, session, task.capabilityId)
  )
    return
  const source = inquirySource(session, intent, state.tasks)
  if (!source || grantRevoked(state, session, source.capabilityId)) return
  const messageId = requestSource(source, session)?.current.messageId
  if (!messageId) return
  return {
    operation: intent.inquiryFor,
    ...(intent.inquiryOrdinal && { ordinal: intent.inquiryOrdinal }),
    taskId: source.id,
    intentId: source.intentId,
    messageId,
  }
}

// Only the exact, later customer turn for this order task can be a jump target.
// Never infer a withdrawal from similar text, a nearby timestamp or a sibling.
type WithdrawalRef = { messageId: string; at: number }
function withdrawalTurn(
  task: Task,
  session: Session,
  ref: WithdrawalRef,
  kind: 'request' | 'question' | 'human',
) {
  if (
    !ref.messageId ||
    !Number.isFinite(ref.at) ||
    task.sandbox ||
    session.sandbox ||
    task.sessionId !== session.id ||
    (task.agentId && task.agentId !== session.agentId)
  )
    return
  const index = lookup(session)
  const owner = session.intents[index.intents.get(task.intentId) ?? -1]
  if (
    !owner?.messageId ||
    !task.input.orderId ||
    owner.entities.orderId !== task.input.orderId ||
    ((task.withdrawalRequest ||
      (task.refundWithdrawalSource && kind === 'request') ||
      (kind === 'human' && attemptOperation(task))) &&
      owner.orderAttempt &&
      (owner.orderAttempt.taskId !== task.id ||
        owner.orderAttempt.operation !== attemptOperation(task) ||
        owner.orderAttempt.messageId !== owner.messageId ||
        owner.orderAttempt.capabilityId !== task.capabilityId))
  )
    return
  const origin = index.messages.get(owner.messageId) ?? -1
  const target = index.messages.get(ref.messageId) ?? -1
  if (origin < 0 || target <= origin || session.messages[origin].role !== 'user') return
  const message = session.messages[target]
  if (message.role !== 'user' || message.createdAt !== ref.at || message.phoneControl) return
  if (task.reconciliation && message.createdAt > task.reconciliation.reviewedAt) return
  if (kind === 'human') {
    // A customer can mention multiple orders or no number. Attribution
    // comes from the server. Never turn an operator reply into evidence.
    if (!message.caseInfo?.humanOnly || task.receipt || !message.text.trim()) return
    const numbers = orderTokens(message.text)
    if (numbers.some((t) => /^SC\d+$/.test(t)) && !numbers.includes(String(task.input.orderId).toUpperCase()))
      return
    return message
  }
  if (message.caseInfo?.humanOnly) return
  if (kind === 'question') {
    const clarification = message.caseInfo?.orderClarification
    if (clarification?.kind !== 'withdraw' || !clarification.intentIds?.includes(owner.id)) return
  }
  return message
}

function orderTokens(raw: string): string[] {
  const text = raw
    .normalize('NFKC')
    .toUpperCase()
    .replace(/(?<![A-Z0-9_-])S[ \t]*C[ \t]*(\d{8})(?![A-Z0-9_-])/g, 'SC$1')
  return text.match(/[A-Z0-9_-]+/g) ?? []
}

// A legacy unknown turn can explain a pending withdrawal only in the
// original candidate chain. Never jump to a sibling or a later, similar ID.
function legacyAnswer(task: Task, session: Session, question: Message, ref: WithdrawalRef) {
  if (!ref.messageId || !Number.isFinite(ref.at)) return
  const index = lookup(session)
  const start = index.messages.get(question.id) ?? -1
  const end = index.messages.get(ref.messageId) ?? -1
  if (end <= start) return
  const reply = session.messages[end]
  if (
    reply.role !== 'user' ||
    reply.createdAt !== ref.at ||
    reply.createdAt < question.createdAt ||
    reply.phoneControl ||
    reply.caseInfo?.humanOnly ||
    reply.caseInfo?.backchannel ||
    reply.caseInfo?.playbackPause ||
    reply.caseInfo?.aiResumed ||
    !session.intents.some(
      (i) => i.messageId === reply.id && i.type === 'unknown' && ['unknown', 'blocked'].includes(i.status),
    )
  )
    return
  for (let n = start + 1; n < end; n++) {
    const m = session.messages[n]
    if (m.role !== 'user' || m.phoneControl || m.caseInfo?.backchannel || m.caseInfo?.playbackPause) continue
    const q = m.caseInfo?.orderClarification
    if (
      q?.kind !== 'withdraw' ||
      !q.intentIds?.includes(task.intentId) ||
      m.caseInfo?.humanOnly ||
      m.caseInfo?.aiResumed
    )
      return
  }
  // The server resolves positive and retained clauses. Verify an exact
  // identifier in the source, including custom IDs and spaced SC numbers.
  const id = String(task.input.orderId).normalize('NFKC').toUpperCase()
  if (orderTokens(reply.text).includes(id)) return reply
}

type WithdrawalEvidence = {
  current?: Message
  request?: Message
  previous?: Message
  later?: Message
  answer?: Message
  issue?: string
}

function customerTurn(m: Message) {
  return m.role === 'user' && !m.phoneControl && !m.caseInfo?.backchannel && !m.caseInfo?.playbackPause
}

// A live review follows new messages. A completed review can only cite
// the last message known at verification, never a later chat with the AI.
function followUp(task: Task, session: Session, current: Message) {
  const index = lookup(session).messages
  const position = index.get(current.id)!
  const review = task.reconciliation
  if (review) {
    const id = review.humanWithdrawal?.latestMessageId
    if (!id) return
    const end = index.get(id) ?? -1
    if (end <= position) return
    const m = session.messages[end]
    if (customerTurn(m) && m.createdAt >= current.createdAt && m.createdAt <= review.reviewedAt) return m
    return
  }
  for (let i = session.messages.length - 1; i > position; i--) {
    const m = session.messages[i]
    if (customerTurn(m)) return index.get(m.id) === i ? m : undefined
  }
}

// Keep direct AI withdrawals, human objections and prior AI clarifications
// independent. A missing historical link cannot erase a valid current one.
export function withdrawalEvidence(task: Task, session?: Session): WithdrawalEvidence {
  const archive = task.reconciliation?.humanWithdrawal
  const choice = task.reconciliation ? undefined : task.withdrawalChoice
  const human = archive ?? (choice?.human ? choice : undefined)
  const request =
    task.withdrawalRequest && session && withdrawalTurn(task, session, task.withdrawalRequest, 'request')
  if (!human && task.withdrawalRequest) return { current: request }
  if (!human && !choice) return {}
  const current =
    session &&
    (human
      ? withdrawalTurn(task, session, human, 'human')
      : choice && withdrawalTurn(task, session, choice, 'question'))
  const previousRef = human?.previous
  const previous = previousRef && session && withdrawalTurn(task, session, previousRef, 'question')
  const question = human ? previous : current
  const answerRef = human ? previousRef?.answer : choice?.unrecognized && choice.answer
  const answer = answerRef
    ? session && question && legacyAnswer(task, session, question, answerRef)
    : undefined
  const proof: WithdrawalEvidence = { current, request }
  if (human) {
    if (!current || !session) return { ...proof, issue: '无法核实人工接待原话，请刷新任务并核对来源会话。' }
    const later = followUp(task, session, current)
    if (later && later.id !== request?.id) proof.later = later
    if (previousRef) {
      const index = lookup(session).messages
      if (!previous || index.get((answer ?? previous).id)! >= index.get(current.id)!)
        return { ...proof, issue: '无法定位澄清消息，请核对来源会话。' }
    }
    if (archive?.latestMessageId && !later) proof.issue = '无法定位核实时的后续消息，请核对来源会话。'
    if (task.withdrawalRequest && !request) proof.issue = '无法定位撤回消息，请核对来源会话。'
  }
  if ((answerRef || choice?.unrecognized) && !answer)
    return { ...proof, previous, issue: '无法核实补号原话，请刷新任务并核对来源会话。' }
  return { ...proof, previous, answer }
}

export function pausedBeforeReview(task: Task) {
  return (
    task.status === 'paused' &&
    task.approval === true &&
    typeof task.approvedAt !== 'number' &&
    task.attempts === 0 &&
    !task.receipt &&
    !task.sandbox
  )
}

// The version identifies the actual decision turn. A mixed turn is never
// evidence for every pending operation that happens to share its number.
export function retainedEvidence(task: Task, session?: Session) {
  const version = task.withdrawalChoiceVersion
  if (
    typeof version !== 'string' ||
    !version.startsWith('retained:') ||
    !session ||
    task.withdrawalChoice ||
    task.refundApplicationWithdrawn ||
    task.withdrawalRequest ||
    task.reconciliation ||
    task.receipt ||
    (task.status !== 'waiting_approval' && !pausedBeforeReview(task)) ||
    !attemptOperation(task)
  )
    return
  const index = lookup(session)
  const owner = session.intents[index.intents.get(task.intentId) ?? -1]
  if (!owner || !requestSource(task, session)) return
  const operation = owner.orderAttempt?.operation ?? owner.type
  if (operation !== attemptOperation(task)) return
  const position = index.messages.get(version.slice('retained:'.length)) ?? -1
  const current = session.messages[position]
  const info = current?.caseInfo
  if (!info || !customerTurn(current) || info.humanOnly || !current.text.trim()) return
  const links = info.retainedWithdrawal ? [info.retainedWithdrawal] : info.retainedWithdrawals
  if (!Array.isArray(links) || (info.retainedWithdrawal && info.retainedWithdrawals)) return
  const matches = links.filter((link) => link?.intentId === task.intentId)
  if (matches.length !== 1) return
  const earlier = index.messages.get(matches[0].answerId) ?? -1
  if (earlier < 0 || earlier >= position) return
  const previous = session.messages[earlier]
  if (
    previous.createdAt > current.createdAt ||
    !withdrawalTurn(task, session, { messageId: previous.id, at: previous.createdAt }, 'human')
  )
    return
  return { current, previous }
}

// A manual objection asks for review. A separate, later AI-channel
// withdrawal can block dispatch without closing that review or the task.
export function refundBlocked(task: Task) {
  return !!(
    task.refundApplicationWithdrawn &&
    (task.refundWithdrawalSource || task.withdrawalChoice?.human) &&
    task.status === 'waiting_approval' &&
    !task.sandbox &&
    !task.receipt
  )
}
export function refundBlockSource(task: Task, session?: Session) {
  const ref = task.refundWithdrawalSource
  if (!refundBlocked(task) || !ref || !session || attemptOperation(task) !== 'order.refund') return
  const source = withdrawalTurn(task, session, ref, 'request')
  if (!source || !customerTurn(source) || !source.text.trim()) return
  const index = lookup(session)
  const owner = session.intents[index.intents.get(task.intentId) ?? -1]
  if (
    !owner ||
    (owner.orderAttempt?.operation ?? owner.type) !== 'order.refund' ||
    !requestSource(task, session)
  )
    return
  const tokens = orderTokens(source.text)
  if (tokens.some((t) => /^SC\d+$/.test(t)) && !tokens.includes(String(task.input.orderId).toUpperCase()))
    return
  return source
}

export function withdrawalSummary(task: Task, session?: Session) {
  if (task.sandbox || refundBlocked(task)) return
  if (task.reconciliation?.humanWithdrawal)
    return task.reconciliation.outcome === 'executed' ? '核实已执行' : '核实未执行'
  if (task.withdrawalChoice) return '撤回待确认'
  if (task.withdrawalRequest) return '客户已请求撤回'
  if (retainedEvidence(task, session)) return '客户确认保留'
}

export function withdrawalMessage(task: Task, session: Session) {
  const proof = withdrawalEvidence(task, session)
  return task.withdrawalRequest && (task.reconciliation?.humanWithdrawal || task.withdrawalChoice?.human)
    ? proof.request?.id
    : proof.current?.id
}

export function withdrawalAnswerMessage(task: Task, session: Session) {
  return withdrawalEvidence(task, session).answer
}

export function relatedWithdrawal(task: Task, session: Session, messageId: string) {
  if (task.refundWithdrawalSource?.messageId === messageId && refundBlockSource(task, session)) return true
  const c = task.withdrawalChoice
  if (!c) {
    const kept = retainedEvidence(task, session)
    return kept?.current.id === messageId || kept?.previous.id === messageId
  }
  if (
    task.reconciliation ||
    (c.messageId !== messageId &&
      task.withdrawalRequest?.messageId !== messageId &&
      c.answer?.messageId !== messageId &&
      c.previous?.messageId !== messageId &&
      c.previous?.answer?.messageId !== messageId)
  )
    return false
  const { current, request, previous, answer } = withdrawalEvidence(task, session)
  return (
    current?.id === messageId ||
    request?.id === messageId ||
    previous?.id === messageId ||
    answer?.id === messageId
  )
}
