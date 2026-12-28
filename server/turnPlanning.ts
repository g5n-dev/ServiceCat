import { retireContext } from './intentOrder.ts'
import {
  withdrawalAnswer,
  reviewDecision,
  retainedRead,
  withdrawalInquiry,
  unnamedWithdrawalInquiry,
} from './withdrawalAnswer.ts'
import { refundRefusal, blockedRefund } from './feeAuthorization.ts'
import {
  mixedWithdrawal,
  waitingOwner,
  retentionStatus,
  retainedSource,
  deferredReview,
} from './mixedWithdrawal.ts'
import { withdrawalChoices } from './withdrawalChoice.ts'
import {
  feeSignals,
  feeDecisions,
  skipsPreviousFee,
  unresolvedAcceptance,
  clarifyFeeOrder,
} from './feeDecision.ts'
import { revokedFee, skipsFeeQuestion } from './feeWithdrawal.ts'
import { quoteForRequest, staleQuote, quotedOrder } from './feeQuote.ts'
import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { feeBlock } from './feeRestriction.ts'
import { renewedRequest } from './consentWords.ts'
import { deniedOrder, feeClarificationCue, orderLimit } from './orderConsent.ts'
import { activeFeeSource, feeChange, feeClarification, type feeContext } from './feeFollowUp.ts'
import { receiptBoundary } from './inquiryScope.ts'
import { aliasConflict, correctedNumber } from './receiptSelection.ts'
import type { Agent, Intent, IntentRule, Session, State, Task, TurnCaseInfo } from '../shared.ts'
import {
  extractAddress,
  orderNumbers,
  normalizeOrderText,
  orderReference,
  orderStatusQuestion,
  previousOrder,
  unboundOtherOrder,
} from './orderReference.ts'
import type { Plan } from './intentPlan.ts'
import {
  orderCondition,
  unconditionalRequest,
  conditionChanged,
  externalCondition,
  unsupportedCondition,
} from './orderCondition.ts'
import { withdrawalQuestion } from './knowledgeQuery.ts'
import { acceptedFeeRequest, consultationKind, confirmsFee } from './orderConsultation.ts'
import type { ReplayText } from './replayText.ts'
import { ordinalWithdrawal, selectWithdrawal } from './ordinalWithdrawal.ts'
import { unavailableInquiry } from './receiptInquiry.ts'
import { ruleOperation } from './orderInquiry.ts'
import {
  preventResubmission,
  refundWithdrawalClause,
  repeatedOperation,
  submissionLimit,
  withdrawOriginal,
} from './submissionScope.ts'
import { keywordScore } from '../intentTerms.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import { type Interruption, speechKey } from '../speech.ts'
import {
  declinesOrderReply,
  declinesSubmission,
  englishWithdrawal,
  keepPending,
  negativeFragment,
  parseSpeech,
  fragmentQuestion,
  isCorrection,
  refusedIntents,
  refusedOrderType,
  replacementText,
  retractFocused,
} from './refusal.ts'
import { switchesTopic } from './topic.ts'
import {
  possibleResume,
  previousInput,
  repeatsInquiry,
  resumeKind,
  splitNegative,
  type turnContext,
} from './turnResume.ts'

export function classifyInput(
  agent: Agent,
  text: string,
  speech: Interruption,
  attached: boolean,
  rules: IntentRule[],
  facts?: ReplayText,
  readFee?: typeof feeContext,
  parse = parseSpeech,
) {
  if (facts?.text !== text) facts = undefined
  const { act, parts, aliases, processing } = parse(text, speech, rules)
  const switching = agent.topic?.enabled && switchesTopic(text)
  const cue = facts ? facts.feeCue : feeClarificationCue(text)
  const acknowledgement = act === 'backchannel' && !attached
  // A request to pause the answer never withdraws orders or pending slots.
  const playbackPause = !attached && act === 'stop' && ['停一下', '别说了'].includes(speechKey(text))
  return {
    text,
    facts,
    readFee,
    feeSignals: facts ? facts.feeSignals : feeSignals(text),
    cue,
    limit: cue && !switching && act !== 'stop' ? orderLimit(text, rules) : undefined,
    condition: facts ? facts.condition : orderCondition(text),
    withdrawalRead: !switching && !attached && act !== 'stop' ? withdrawalInquiry(text, rules) : undefined,
    withdrawal: facts ? facts.withdrawal : ordinalWithdrawal(text),
    declining: facts ? facts.declining : declinesOrderReply(text),
    act,
    processing,
    parts,
    aliases,
    rules,
    switching,
    acknowledgement,
    attached,
    playbackPause,
    control: acknowledgement || playbackPause,
  } as const
}

type Input = ReturnType<typeof classifyInput>
type Context = ReturnType<typeof turnContext>
type Pending = (session: Session, intentId: string) => string[] | undefined

const directQuestion =
  /[?？]|[吗么呢]|怎么办|如何|怎么|是否|有没有|查|物流|快递|政策|规则|为什么|什么时候|多久|\b(?:what|where|why|how|status|track)\b/i
export const restateCondition = '请将完整条件、操作和订单号一起说明。本次未提交变更。'
const clarifyOrder = '“上一笔”无法确定唯一订单。请一起说明完整订单号和要办理的业务，已有申请暂时保持不变。'
const clarifyWithdrawal = '请提供要撤回申请的完整订单号。确认前原申请仍有效，本次未撤回。'

function writeRules(text: string, rules: IntentRule[]) {
  const lower = text.toLowerCase()
  return rules.filter(
    (r) =>
      (isOrderWrite(r.capabilityId) || isOrderWrite(r.type) || r.risk === 'high') &&
      keywordScore(lower, r.keywords),
  )
}

function pendingWrite(session: Session, i: Intent, pending: Pending) {
  if (i.contextClosed || i.status === 'provisional') return false
  if (i.status === 'missing') return isOrderWrite(i.type) || isOrderWrite(i.capabilityId) || i.risk === 'high'
  return pending(session, i.id)?.some(
    (id) =>
      isOrderWrite(id) ||
      (id === i.capabilityId &&
        !['order.query', 'logistics.query', 'knowledge.query'].includes(id) &&
        (isOrderWrite(i.type) || i.risk === 'high')),
  )
}

function scopedChange(ids: string[], replacement?: Session, withdrawalSummary?: string) {
  const scoped = new Set(ids)
  return {
    scoped,
    target: scoped,
    all: false,
    suspendUnfocused: false,
    clarification: undefined,
    withdrawalSummary,
    replacement,
  }
}

type WriteStatus = (session: Session, intent: Intent, operation: string) => string | undefined
const unselected = '没有匹配的待处理请求，其他任务保持不变。'

function processingChange(
  session: Session,
  context: Context,
  input: Input,
  info: TurnCaseInfo,
  statusOf: WriteStatus,
  pending: Pending,
) {
  const { text } = input
  const prior = context.previous?.caseInfo?.orderClarification
  const choices = prior?.kind === 'order' ? prior.intentIds : undefined
  let control = input.processing
  if (
    !control &&
    session.channel !== 'chat' &&
    /^(?:再)?办(?:理)?了?[。！!. ]*$/.test(text) &&
    /^(?:别|不要|不用)再?[。！!. ]*$/.test(context.previous?.text ?? '')
  )
    control = 'withdraw'
  if (
    !control &&
    session.channel !== 'chat' &&
    /^先别[。！!. ]*$/.test(context.previous?.text ?? '') &&
    /^着?急[。！!. ]*$/.test(text)
  )
    control = 'wait'
  if (!control && choices && (orderReference(text).slotOnly || correctedNumber(text))) control = 'status'
  if (!control) return
  const { ids, ambiguous } = orderReference(text)
  let order = ids[0]
  if (control === 'split') {
    const parts = text
      .split(/[,，。;；！!]|(?:另外|同时|但是|但)/)
      .map((v) => v.trim())
      .filter(Boolean)
    const stop = parts.find((v) => v.includes('办'))
    const keep = parts.find((v) => v.includes('保留'))
    if (
      parts.length !== 2 ||
      !stop ||
      !keep ||
      stop === keep ||
      ids.length !== 2 ||
      ambiguous ||
      orderReference(stop).ids.length !== 1 ||
      !orderReference(keep.replace('保留', '').trim()).slotOnly
    )
      return { clarification: '请分别说明要保留或撤回的业务和完整订单号。原申请保持不变。' }
    order = orderReference(stop).ids[0]
  }
  const type = repeatedOperation(text)
  const withdraw = control === 'withdraw' || control === 'split'
  const owners: {
    intent: Intent
    operation: NonNullable<Intent['inquiryFor']>
    status: string
    open: boolean
  }[] = []
  for (const intent of session.intents) {
    if (
      !intent.messageId ||
      intent.topicClosed ||
      intent.contextClosed ||
      (choices && !choices.includes(intent.id)) ||
      (order && intent.entities.orderId !== order)
    )
      continue
    const rule = input.rules.find((r) => r.id === intent.ruleId)
    const operation = rule && ruleOperation(rule, input.rules)
    if (!operation || (type && operation !== type)) continue
    const missing = intent.status === 'missing'
    const status = missing ? 'missing' : statusOf(session, intent, operation)
    if (status)
      owners.push({
        intent,
        operation,
        status,
        open: missing || !!pending(session, intent.id)?.includes(operation),
      })
  }
  const clarify = () => {
    const visible = owners.filter((o) => !withdraw || o.open)
    info.orderClarification = {
      kind: withdraw ? 'withdraw' : 'order',
      intentIds: withdraw || visible.length <= 8 ? visible.map((o) => o.intent.id) : [],
    }
    return {
      clarification: withdraw
        ? '请说明要撤回的业务和完整订单号。确认前原申请仍有效，本次未撤回。'
        : '请说明要核对的业务和完整订单号。本次没有撤回或重复提交。',
    }
  }
  if (ambiguous || (ids.length > 1 && control !== 'split') || unboundOtherOrder(text, ids)) return clarify()
  if (!owners.length && order && withdraw && control !== 'split') {
    // A customer may decline an unanswered order slot in the same breath
    // as the ID. Exact existing owners above always take precedence.
    const slots = context
      .focus()
      .filter(
        (i) =>
          i.status === 'missing' && !i.entities.orderId && isOrderWrite(i.type) && (!type || i.type === type),
      )
    if (slots.length === 1)
      return scopedChange([slots[0].id], undefined, '这项申请尚未提交，已停止补充信息。')
  }
  if (!owners.length) return { clarification: unselected }
  // An unfinished question can be declined without touching earlier
  // approvals. A bare “stop” never chooses between two approved orders.
  const focused = context.focus()
  const slots = owners.filter((o) => o.status === 'missing' && focused.includes(o.intent))
  const active = owners.filter((o) => o.open)
  const candidates = slots.length ? slots : active.length && withdraw ? active : owners
  if (candidates.length !== 1) return clarify()
  const { intent, operation, status, open } = candidates[0]
  if (status === 'missing')
    return scopedChange(
      [intent.id],
      undefined,
      '这项申请尚未提交，已停止补充信息。如需办理，请重新说明业务和完整订单号。',
    )
  if (withdraw && open) {
    if (input.condition) info.orderClarification = { kind: 'condition', intentIds: [intent.id] }
    return scopedChange([intent.id])
  }
  if (status === 'unavailable') return { clarification: unavailableInquiry }
  // Resolve the subject only. The read still needs its own DSL route,
  // operator approval when configured, and a verified source receipt.
  if (control === 'status') {
    const orderId = intent.entities.orderId
    if (!orderId) return clarify()
    return { inquiry: { operation, orderId }, clarification: undefined }
  }
  const label = '订单 ' + intent.entities.orderId + ' 的原申请'
  if (!open) return { clarification: label + '已不在待处理队列，本次没有撤回或重复提交。请查询办理结果。' }
  const progress = status === 'waiting_approval' ? '仍在等待审批，尚未执行。' : '仍在处理中。'
  return {
    clarification:
      (control === 'keep' ? '没有重复提交。' : '') +
      label +
      progress +
      (control === 'wait' ? '审批未暂停。' : '') +
      '本次未撤回。如需停止办理，请说明要撤回的业务和完整订单号。',
  }
}

// A house number is not an order identifier. Bind a destination separately
// from the ID, then enforce both on the actual mutation (possibly in the
// middle of a flow). Never infer cancellation of a dispatched operation.
function submissionChange(
  session: Session,
  context: Context,
  input: Input,
  statusOf: WriteStatus,
  pending: Pending,
) {
  const { parts, aliases, text } = input
  if (!parts?.length || aliases || previousOrder.test(text)) return
  const actions = parts.flatMap((part) => {
    const type = refusedOrderType(part)
    return type ? [{ part, type }] : []
  })
  if (actions.length > 1) return
  const action = actions[0]
  const original = !action && parts.some((p) => withdrawOriginal.test(p.trim()))
  const retained = parts.filter((p) => preventResubmission(p) || keepPending.test(p))
  const keep = !action && !original && retained.length > 0
  if (!action && !keep && !original) return
  const part = action?.part ?? (keep ? retained.join('，') : text)
  const type = action?.type ?? repeatedOperation(part)
  const address = type === 'order.address' ? extractAddress(part)?.replace(/了$/, '') : undefined
  const targetText = keep ? part.replace(/\banother one\b/i, '') : part
  const { ids, ambiguous } = orderReference(targetText)
  if (ids.length > 1 || ambiguous || unboundOtherOrder(targetText, ids)) {
    if (!keep && !original && !address) return
    return { clarification: '请说明完整订单号和要保留或撤回的申请。其他任务保持不变。' }
  }
  const order = ids[0]
  const focused = context.focus()
  // A just-opened address or order slot has no task yet. Never skip it
  // and apply “withdraw that request” to a different earlier approval.
  if (address || keep || original) {
    const missing = focused.filter(
      (i) =>
        i.status === 'missing' &&
        isOrderWrite(i.type) &&
        (!type || i.type === type) &&
        (!order || !i.entities.orderId || order === i.entities.orderId) &&
        (!address || !i.entities.address || i.entities.address === address),
    )
    if (missing.length === 1 && (!order || missing[0].entities.orderId === order))
      return scopedChange([missing[0].id])
    if (original && !order && focused.length > 0 && !focused.some((i) => isOrderWrite(i.type)))
      return { clarification: '请说明完整订单号和要撤回的申请。其他任务保持不变。' }
  }
  const owners = []
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const owner = session.intents[n]
    if (!owner.messageId || owner.topicClosed || !owner.entities.orderId) continue
    if (order && owner.entities.orderId !== order) continue
    if (!order && owner.contextClosed) continue
    if (type && owner.type !== type) continue
    if (!type && !isOrderWrite(owner.type)) continue
    if (address && owner.entities.address !== address) continue
    const status = statusOf(session, owner, owner.type)
    if (status) owners.push({ owner, status })
  }
  if (!owners.length) {
    // A refused destination can have no matching request. Still honour
    // an independent, fully identified lookup without revoking anything.
    if (
      address &&
      order &&
      /^(?:只|请)?查(?:询)?(?:订单|物流|快递)\s*SC\d{8}$/i.test(replacementText(text, parts))
    )
      return scopedChange([], context.planning, unselected)
    if (address || keep || original) return { clarification: unselected }
    return
  }
  const explicit = owners.filter(({ owner }) => focused.includes(owner))
  const matches = !order && explicit.length ? explicit : owners
  if ((!order || !type) && matches.length > 1 && (keep || original || address)) {
    return { clarification: '请说明完整订单号和要保留或撤回的申请。其他任务保持不变。' }
  }
  const { owner, status } = matches[0]
  const label = '订单 ' + owner.entities.orderId + ' 的原申请'
  const prefix = keep ? '没有重复提交。' : ''
  // A receipt can answer the withdrawal but not an independent enquiry.
  // Keep an empty revocation set and let the usual policy and DSL process
  // the remaining clause. This also avoids cancelling any later read.
  const remaining = replacementText(text, parts)
  const reply = (summary: string) =>
    remaining && /查|看|物流|快递|包裹|配送|发货|到哪|\b(?:track|check|shipping|package)\b/i.test(remaining)
      ? scopedChange([], context.planning, summary)
      : { clarification: summary }
  // Loss of read permission must not turn a withdrawal into evidence of
  // the old outcome. A never-dispatched write can still be stopped.
  if (status === 'unavailable' && (keep || !pending(session, owner.id)?.includes(owner.type)))
    return reply(unavailableInquiry)
  if (status === 'uncertain') {
    const notice = prefix + label + '已提交，结果尚未确认，无法确认是否撤回，请联系人工核实。'
    if (!keep && order && type === 'order.refund' && refundWithdrawalClause(text))
      return { clarification: notice, withdrawalNotice: owner.id }
    return reply(notice)
  }
  if (status === 'not_executed') return reply(prefix + label + '经人工核实未执行。本次没有重新提交。')
  if (status === 'completed') return reply(prefix + label + '已执行，未撤回。如需变更，请联系人工客服。')
  if (keep) {
    const progress =
      status === 'waiting_approval'
        ? '仍在等待审批。如需撤回，请说明撤回的业务和订单号。'
        : status === 'failed' || status === 'cancelled'
          ? '已停止，本次未重新申请。'
          : '仍在处理中，本次未撤回。'
    return reply(prefix + label + progress)
  }
  if (!address && !original) return
  if (status === 'failed' || status === 'cancelled') return { clarification: unselected }
  return scopedChange([owner.id], !original && remaining ? context.planning : undefined)
}

function mutation(i: Pick<Intent, 'type' | 'capabilityId'>) {
  return isOrderWrite(i.type) ? i.type : isOrderWrite(i.capabilityId) ? i.capabilityId : undefined
}

function sameMutation(a: Pick<Intent, 'type' | 'capabilityId'>, b: Pick<Intent, 'type' | 'capabilityId'>) {
  const operation = mutation(a)
  return !!operation && operation === mutation(b)
}

function awaitingOutcome(session: Session, i: Intent, statusOf: WriteStatus) {
  const operation = i.orderAttempt?.operation ?? i.type
  return (
    !i.inquiryFor &&
    !i.contextClosed &&
    !!i.entities.orderId &&
    isOrderWrite(operation) &&
    statusOf(session, i, operation) === 'uncertain'
  )
}

function withdrawChoice(session: Session, owner: Intent, statusOf: WriteStatus) {
  if (awaitingOutcome(session, owner, statusOf))
    return {
      clarification:
        '订单 ' + owner.entities.orderId + ' 的操作已提交，结果尚未确认，无法确认是否撤回，请联系人工核实。',
      withdrawalNotice: owner.id,
    }
  return scopedChange([owner.id])
}

// A single verb can govern both applications. Do not let the first
// matching rule cancel half a request. Only two unambiguous, unstarted
// applications for the same order may share this decision.
function pairedWithdrawal(
  session: Session,
  text: string,
  rules: IntentRule[],
  statusOf: WriteStatus,
  pending: Pending,
  jobs?: (s: Session) => readonly Task[],
) {
  if (text.length > 180 || !/撤回|撤销/.test(text) || !text.includes('退款') || !text.includes('取消订单'))
    return
  const words = normalizeOrderText(text)
    .trim()
    .replace(/[。!.]+$/, '')
  const normalized = words.replace(/\s/g, '')
  if (!/(?:退款(?:申请)?(?:和|与|以及|、)取消订单|取消订单(?:申请)?(?:和|与|以及|、)退款)/.test(normalized))
    return
  // Interrogative or incomplete pairs must not fall through to a parser
  // that sees just the first verb. Never borrow the kept clause's ID.
  const clarify = { clarification: '请分别说明要核对或撤回的申请和完整订单号。本次未撤回任何一项。' }
  // Bind both references before removing whitespace. A spoken SC prefix
  // can normalize, but two groups of digits must never become one ID.
  const [rawCommand, rawKeep, ...rest] = words.split(/[,;。](?=\s*保\s*留)/)
  const ref = orderReference(rawCommand)
  const command = rawCommand.replace(/\s/g, '')
  const keep = rawKeep?.replace(/\s/g, '')
  if (rest.length || ref.ambiguous || ref.ids.length !== 1 || normalized.includes('@')) return clarify
  const id = ref.ids[0]
  const other = rawKeep ? orderReference(rawKeep) : undefined
  if (keep && other) {
    if (
      other.ambiguous ||
      other.ids.length !== 1 ||
      other.ids[0] === id ||
      !/^保留(?:订单号?|单号)?@的?(?:退款|取消订单)(?:申请)?$/.test(
        keep.toUpperCase().replace(other.ids[0], '@'),
      )
    )
      return clarify
  }
  const phrase = command.toUpperCase().replace(id, '@')
  const pair =
    /^(?:(?:请|帮我|请帮我)?(撤回|撤销))?(?:订单号?|单号)?@[,的]?(退款|取消订单)(?:申请)?(?:和|与|以及|、)(退款|取消订单)(?:申请)?(?:都|一起|全部)?(撤回|撤销)?$/.exec(
      phrase,
    )
  if (!pair || pair[2] === pair[3] || (!pair[1] && !pair[4])) return clarify
  const targets: string[] = []
  for (const operation of ['order.refund', 'order.cancel'] as const) {
    const owner = waitingOwner(session, { orderId: id, operation }, statusOf, pending, jobs)
    if (!owner) return clarify
    targets.push(owner.id)
  }
  let summary = '已撤回订单 ' + id + ' 尚未执行的退款和取消订单申请。'
  if (!keep || !other) return scopedChange(targets, undefined, summary)
  const orderId = other.ids[0]
  const operation = keep.includes('退款') ? 'order.refund' : 'order.cancel'
  const owner = waitingOwner(session, { orderId, operation }, statusOf, pending, jobs)
  if (!owner) return clarify
  if (operation === 'order.refund' && refundRefusal({ rules }, session, owner))
    return scopedChange(targets, undefined, summary + blockedRefund(orderId))
  const source = retainedSource(withdrawalChoices(session), owner.id)
  summary +=
    '订单 ' +
    orderId +
    ' 的' +
    (operation === 'order.refund' ? '退款' : '取消订单') +
    '申请已确认保留，' +
    retentionStatus(session, owner, jobs, !!source)
  return { ...scopedChange(targets, undefined, summary), retained: source ? [source] : [] }
}

// Older journals can contain a genuine reply that an earlier planner
// treated as unknown. Only a fresh, unambiguous instruction can resolve
// that specific application. An unrelated inquiry never reopens a slot.
function missedWithdrawal(
  session: Session,
  input: Input,
  pending: Pending,
  info: TurnCaseInfo,
  statusOf: WriteStatus,
) {
  const { text, rules } = input
  if (!/撤|保留|继续办理|留着/.test(text)) return
  const review =
    session.intents.some((i) => i.type === 'unknown') || session.messages.some((m) => m.caseInfo?.humanOnly)
  const alias = /撤回|撤销/.test(text) && session.intents.some((i) => i.orderAttempt?.aliasTerms?.length)
  if (!review && !alias) return
  const decision = reviewDecision(text, writeRules(text, rules))
  if (!decision) return
  const named = (i: Intent) => decision.rules.some((r) => r.id === i.ruleId && r.type === i.type)
  // A custom rule may reach the write after a lookup. Resolve the actual
  // submitted operation, never the first node or a newly assigned alias.
  if (alias && decision.id && decision.select && decision.rules.length) {
    const candidates = session.intents.filter(
      (i) =>
        !i.inquiryFor &&
        !i.topicClosed &&
        i.entities.orderId === decision.id &&
        named(i) &&
        i.orderAttempt?.aliasTerms?.some((word) => text.toLowerCase().includes(word.toLowerCase())) &&
        (pendingWrite(session, i, pending) || awaitingOutcome(session, i, statusOf)),
    )
    if (candidates.length === 1 && awaitingOutcome(session, candidates[0], statusOf))
      return withdrawChoice(session, candidates[0], statusOf)
  }
  if (!review) return
  const choices = withdrawalChoices(session)
  const available = (i: Intent) => {
    if (i.contextClosed || i.inquiryFor || !i.entities.orderId) return false
    if (pendingWrite(session, i, pending)) return true
    const op = i.orderAttempt?.operation ?? i.type
    return isOrderWrite(op) && ['failed', 'uncertain'].includes(statusOf(session, i, op) ?? '')
  }
  const reviewed = session.intents.filter(
    (i) =>
      (choices.get(i.id)?.withdrawalChoice?.answer || choices.get(i.id)?.withdrawalChoice?.human) &&
      (!decision.id || i.entities.orderId === decision.id) &&
      available(i),
  )
  if (!reviewed.length) return
  const clarify = { clarification: '请提供完整单号，并说明要保留或撤回的业务。本次未变更。' }
  const addressed = decision.rules.length ? reviewed.filter(named) : reviewed
  const order = decision.id ?? (addressed.length === 1 ? addressed[0].entities.orderId : undefined)
  if (!order) return clarify
  // A more recent application on the same order is a competing owner.
  // Don't let its number settle the earlier review, or vice versa.
  const matches = session.intents.filter(
    (i) => i.entities.orderId === order && (!decision.rules.length || named(i)) && available(i),
  )
  if (matches.length !== 1) return clarify
  const owner = matches[0]
  if (!reviewed.includes(owner)) {
    if (!decision.select || !decision.id || !decision.rules.length) return clarify
    if (!pendingWrite(session, owner, pending) && !awaitingOutcome(session, owner, statusOf)) return clarify
    return withdrawChoice(session, owner, statusOf)
  }
  const operation = owner.orderAttempt?.operation ?? owner.type
  const service =
    operation === 'order.refund'
      ? '退款'
      : operation === 'order.cancel'
        ? '取消订单'
        : operation === 'order.address'
          ? '修改地址'
          : ''
  const label = '订单 ' + owner.entities.orderId + (service ? ' 的' + service : '')
  const status = statusOf(session, owner, operation)
  if (decision.select) {
    if (status === 'failed')
      return {
        clarification: label + ' 的原操作已失败。已记录撤回要求，不会重试原任务。',
        withdrawalNotice: owner.id,
      }
    return withdrawChoice(session, owner, statusOf)
  }
  if (
    (owner.orderAttempt?.operation ?? owner.type) === 'order.refund' &&
    refundRefusal({ rules }, session, owner)
  )
    return { clarification: blockedRefund(order) }
  if (deferredReview(text))
    return { clarification: label + '申请未变更，仍需核实。请明确说明要保留还是撤回。' }
  const warning = choices.get(owner.id)!.withdrawalChoice!
  info.retainedWithdrawal = {
    intentId: owner.id,
    answerId: warning.human ? warning.messageId : warning.answer!.messageId,
  }
  if (status === 'failed') return { clarification: label + ' 已确认保留原申请。原操作已失败，本次没有重试。' }
  if (status === 'queued' || status === 'paused')
    return {
      clarification:
        label +
        ' 已确认保留原申请。' +
        (status === 'paused' ? '仍处于暂停状态，恢复后需重新审批。' : '仍需审批。'),
    }
  return { clarification: label + ' 已确认保留原申请。本次没有重新提交或更改办理结果。' }
}

function resolveRead(
  session: Session,
  choice: NonNullable<TurnCaseInfo['orderClarification']>,
  read: NonNullable<ReturnType<typeof retainedRead>>,
  rules: IntentRule[],
):
  | { clarification: string }
  | {
      clarification: undefined
      inquiry: {
        operation: NonNullable<Intent['inquiryFor']> | 'logistics.query'
        orderId: string
        clause: string
      }
    } {
  const { orderId, input: clause } = read
  const owners = session.intents.filter(
    (i) => choice.intentIds?.includes(i.id) && i.entities.orderId === orderId && !i.topicClosed,
  )
  const operation =
    read.operation ??
    (owners.length === 1 && (owners[0].orderAttempt?.operation ?? ruleOperation(owners[0], rules)))
  if (operation) return { inquiry: { operation, orderId, clause }, clarification: undefined }
  return { clarification: '请说明要核对的业务和完整订单号。本次未撤回或重新提交申请。' }
}

function answerWithdrawal(
  session: Session,
  question: NonNullable<TurnCaseInfo['orderClarification']>,
  input: Input,
  pending: Pending,
  info: TurnCaseInfo,
  statusOf: WriteStatus,
) {
  const { text, rules } = input
  const named = writeRules(text, rules)
  // Evaluate receipt questions before custom keywords can consume them.
  if (!/撤/.test(text) && named.some((r) => orderStatusQuestion(text, r))) return 'read'
  const answer = withdrawalAnswer(text, named)
  if (answer) {
    const candidates = new Set(question.intentIds)
    // Switching to an explicitly named different operation must not
    // rebind a stale rule alias or infer the target from the kept clause.
    const operation = answer.independent && ruleOperation(answer.rules[0], rules)
    const separate =
      operation &&
      candidates.size > 0 &&
      session.intents.every(
        (i) => !candidates.has(i.id) || (i.orderAttempt?.operation ?? i.type) !== operation,
      )
    const owners = session.intents.filter(
      (i) =>
        (candidates.has(i.id) ||
          (separate && !i.topicClosed && (i.orderAttempt?.operation ?? i.type) === operation)) &&
        i.entities.orderId === answer.id &&
        (!answer.rules.length || answer.rules.some((r) => r.id === i.ruleId && r.type === i.type)) &&
        (pendingWrite(session, i, pending) || awaitingOutcome(session, i, statusOf)),
    )
    if (owners.length === 1) return withdrawChoice(session, owners[0], statusOf)
    info.orderClarification = question
    return {
      clarification: '没有匹配的唯一待处理申请。请一起说明要撤回的业务和完整订单号，其他申请保持不变。',
    }
  }
  // A change of mind must also disarm the *next* bare number. An
  // unrelated service-hours question can retain the pending selection.
  if (/继续|接着|保留|照常|\b(?:continue|resume|keep)\b/i.test(text) && !/撤回|撤销/.test(text)) {
    info.orderClarification = { kind: 'order' }
    return {
      clarification:
        '刚才在确认撤回申请，这次提到了继续。请说明要保留还是撤回哪笔申请，并提供完整单号。本次未变更。',
    }
  }
  if (
    /不要动|别动|等一下|等等|别碰|别操作|改变主意|留着|不动|不撤|别撤|没.{0,12}撤|(?:不|别|无需|不用|不是|未)[^，。]{0,18}(?:撤|取消)|不是|问问|问一下|算了|不用了|了解|能不能撤/.test(
      text,
    )
  )
    return { clarification: '本次未撤回或新建申请。如需查询进度，请说明业务和完整订单号。' }
  if (/进度|状态|到哪一步/.test(text) && !/撤/.test(text)) return 'read'
  if (
    orderReference(text).ids.length &&
    (named.length || /撤/.test(text)) &&
    !input.condition &&
    !/重新|新申请|重新发起/.test(text) &&
    !directQuestion.test(text)
  )
    return { clarification: '请明确说明要撤回的业务和完整订单号。本次未撤回或新建申请。' }
}

// A number after "withdraw the previous refund" can only point to an
// existing, named request. Never open a new slot or select a later task.
function previousRequest(
  session: Session,
  context: Context,
  input: Input,
  pending: Pending,
  info: TurnCaseInfo,
  statusOf: WriteStatus,
) {
  const { text, rules } = input
  const question = context.previous?.caseInfo?.orderClarification
  if (question?.kind === 'repeat') return
  const previous =
    previousOrder.test(text) &&
    !/\b(?:submit|request|issue) (?:a )?new refund\b[^,.]{0,70}[,.]\s*(?:the )?previous one failed[. ]*$/i.test(
      text,
    )
  if (!previous && (!question || question.kind === 'condition')) return
  // Asking whether an earlier request was withdrawn, or declining to
  // withdraw it, must not arm a subsequent bare number. In particular,
  // don't carry the old intent IDs past a change of mind.
  if (
    (previous || question?.kind === 'withdraw') &&
    (/撤回|撤销|取消.*(?:退款|申请)|退款.*取消/.test(text) ||
      (question?.kind === 'withdraw' && /问问|问一下|不撤|算了|不用了/.test(text))) &&
    (directQuestion.test(text) ||
      /(?:不(?:是|要|用|必|想|愿|希望|同意|需要|打算)?|没(?:有)?|别|请勿|禁止)[^，,。；;]{0,36}(?:撤回|撤销|取消)|问问|问一下|算了|不用了/.test(
        text,
      ))
  )
    return { clarification: '本次未撤回或新建申请。如需查询进度，请说明业务和完整订单号。' }
  const { ids } = orderReference(text)
  const named = writeRules(text, rules)
  const withdraw =
    /撤回|撤销|不用|不办|不要|别退|别取消|不退了|取消.*(?:申请|请求|退款)|退款取消/.test(text) ||
    (englishWithdrawal.test(text) &&
      !keepPending.test(text) &&
      !withdrawalQuestion.test(text) &&
      !/\bcancel\s+(?:my\s+|the\s+)?(?:earlier|last|previous|prior)\s+order\b/i.test(text))
  if (ids.length && (!previous || (!withdraw && !unboundOtherOrder(text, ids)))) return
  if (previous && !withdraw && !ids.length && named.length === 1 && orderStatusQuestion(text, named[0])) {
    const operation = ruleOperation(named[0], rules)
    // The read planner also recognises aliases of the same operation.
    // Never let a more recent alias move the question to another order.
    const prior = session.intents.filter((i) => {
      if (
        i.topicClosed ||
        i.contextClosed ||
        i.inquiryFor ||
        !i.entities.orderId ||
        ['missing', 'blocked', 'provisional', 'unknown'].includes(i.status)
      )
        return false
      const rule = rules.find((r) => r.id === i.ruleId)
      return i.type === operation || (rule && ruleOperation(rule, rules) === operation)
    })
    if (operation && prior.length === 1 && prior[0].ruleId === named[0].id && prior[0].type === named[0].type)
      return
  }
  const owners = session.intents.filter(
    (i) =>
      (!named.length || named.some((r) => r.id === i.ruleId && r.type === i.type)) &&
      (pendingWrite(session, i, pending) || (withdraw && awaitingOutcome(session, i, statusOf))),
  )
  if (withdraw) {
    if (ids.length === 1) {
      const selected = owners.filter((i) => i.entities.orderId === ids[0])
      if (selected.length === 1) return withdrawChoice(session, selected[0], statusOf)
    }
    if (
      owners.length === 1 &&
      (!owners[0].entities.orderId ||
        (!ids.length && retractFocused(text) && /\brequest\b/i.test(text) && !orderReference(text).ambiguous))
    )
      return scopedChange([owners[0].id])
    info.orderClarification = {
      kind: 'withdraw',
      intentIds: owners.map((i) => i.id),
    }
    return { clarification: clarifyWithdrawal }
  }
  if (input.condition && !directQuestion.test(text) && owners.length === 1) {
    info.orderClarification = { kind: 'condition', intentIds: [owners[0].id] }
    return scopedChange([owners[0].id])
  }
  if (!previous && !named.length && /营业|客服|物流|快递|查询|进度|状态|政策/.test(text)) {
    if (question?.intentIds && /营业|政策/.test(text)) info.orderClarification = question
    return
  }
  info.orderClarification = question?.kind === 'withdraw' ? question : { kind: 'order' }
  return { clarification: info.orderClarification.kind === 'withdraw' ? clarifyWithdrawal : clarifyOrder }
}

// A condition supplied in a later utterance can narrow a request but can
// never create a new authorization by itself. Remove only an identified
// earlier job; the scheduler will replan an explicitly repeated verb.
function amendment(session: Session, context: Context, input: Input, pending: Pending, info: TurnCaseInfo) {
  const { text, condition, rules } = input
  const withdraw = retractFocused(text)
  if (!withdraw && !condition) return
  const named = withdraw ? [] : writeRules(text, rules)
  const suspension =
    /\b(?:hold off|on hold|hold on|wait for|please wait|stop processing|before processing)\b/i.test(text)
  if (
    !withdraw &&
    !named.length &&
    !suspension &&
    directQuestion.test(text) &&
    !/仅限|只限|先告诉我|先不处理|先别执行|必须|先暂停|等我/.test(text)
  )
    return
  if (!suspension && named.some((rule) => orderStatusQuestion(text, rule))) return
  const { ids, ambiguous } = orderReference(text.replace(/\d+(?:\.\d+)?\s*(?:元|块钱|块|人民币|%)/g, ''))
  if (ambiguous || ids.length > 1 || (!withdraw && unboundOtherOrder(text, ids))) return
  const focus = context.focus()
  const order =
    ids[0] ??
    (!context.planning.ambiguousOrderFocus && focus.find((i) => i.entities.orderId)?.entities.orderId)
  const candidates = session.intents.filter(
    (i) =>
      pendingWrite(session, i, pending) &&
      (!named.length ||
        named.some(
          (r) =>
            (r.id === i.ruleId && r.type === i.type) ||
            (!!order &&
              i.entities.orderId === order &&
              (sameMutation(i, r) ||
                (!!ruleOperation(r, rules) && ruleOperation(i, rules) === ruleOperation(r, rules)) ||
                pending(session, i.id)?.some((id) => isOrderWrite(id) && id === mutation(r)))),
        )),
  )
  // “退款那笔” explicitly refers to the earlier application, even
  // after a lookup of another order. Never borrow the lookup's ID.
  if (
    !ids.length &&
    named.length &&
    (suspension ||
      /(?:退款|退货|撤单|取消)(?:的)?那(?:一)?(?:笔|单)|\b(?:refund|cancel)\s+(?:it|that one|the same one)\b/i.test(
        text,
      )) &&
    !candidates.some((i) => i.entities.orderId === order)
  ) {
    info.orderClarification = { kind: 'condition', intentIds: candidates.map((i) => i.id).slice(0, 8) }
    if (candidates.length === 1) return scopedChange([candidates[0].id])
    return { clarification: restateCondition }
  }
  const focused = candidates.filter((i) => focus.includes(i))
  const prior = order
    ? candidates.filter((i) => i.entities.orderId === order || (!i.entities.orderId && focused.includes(i)))
    : focused.length
      ? focused
      : candidates
  if (prior.length !== 1) {
    if (!named.length && !withdraw) {
      info.orderClarification = { kind: 'condition' }
      return { clarification: restateCondition }
    }
    return
  }
  const owner = prior[0]
  const sameRule = named.some((r) => r.id === owner.ruleId && r.type === owner.type)
  if (
    named.length &&
    (owner.status === 'missing' || (sameRule && owner.entities.shipping_status === condition))
  )
    return
  if (!withdraw && !named.length) info.orderClarification = { kind: 'condition', intentIds: [owner.id] }
  const independentLookup =
    suspension && /[,，;；。.]\s*(?:先|再|请|then |please )?(?:查|看|check\b|track\b)/i.test(text)
  return scopedChange([owner.id], named.length || independentLookup ? context.planning : undefined)
}

const clarifyPayment =
  '本次未撤回费用授权或提交新的变更。请说明要取消的是缴费、费用授权还是订单，并提供完整订单号。'

// A multi-result receipt turn changes the meaning of a later bare
// number. Retire unanswered writes without touching submitted tasks.
// An ordinary single shipping question can still interrupt slot filling.
function retireWriteSlots(session: Session, info: TurnCaseInfo) {
  const current = session.messages.at(-1)
  const journal = current?.caseInfo === info ? current.intentChange : undefined
  for (const i of session.intents)
    if (
      i.status === 'missing' &&
      !i.inquiryFor &&
      (isOrderWrite(i.type) || isOrderWrite(i.capabilityId) || i.risk === 'high')
    )
      retireContext(i, journal)
}

// Only short, unfinished speech fragments may be joined. They cannot
// supply an order ID, action, rule or authority from a previous request.
const unfinishedLimit =
  /^(?:我?先(?:查|确|核|问|看)?|我?还在|我?只(?:是|想)?|不|不能|先不|先不用)[，。！？、,.!…\s]*$/

function proposalAnswer(
  session: Session,
  context: Context,
  input: Input,
  pending: Pending,
  info: TurnCaseInfo,
) {
  const { text } = input
  const previous = context.previous
  if (!previous || text.length > 160) return
  let anchor = previous.id
  let limit = submissionLimit(text)
  if (
    ['voice', 'phone', 'avatar'].includes(session.channel) &&
    !previous.caseInfo?.aiResumed &&
    unfinishedLimit.test(previous.text) &&
    previous.text.length <= 16 &&
    text.length <= 36
  ) {
    const joined = submissionLimit(previous.text + text)
    if (joined) {
      const origin = previousInput(session, session.messages.lastIndexOf(previous))
      if (origin) {
        anchor = origin.id
        limit = joined
      }
    }
  }
  const consultation = input.facts ? input.facts.consultation : consultationKind(text)
  let order: string | undefined
  let operation: string | undefined
  // A fee prerequisite can explicitly target an earlier application.
  // Match one verified ID only; do not let a different or partial number
  // fall back to the most recent proposal.
  if (!limit && /先/.test(text) && /费|价|钱/.test(text) && /\d/.test(text)) {
    const ref = orderReference(text)
    if (!ref.ambiguous && ref.ids.length === 1) {
      const [id] = ref.ids
      const rest = text.toUpperCase().replace(id, '').trim()
      const label = /^(退款|取消订单|改址)\s*/.exec(rest)
      const answer = submissionLimit(rest.slice(label?.[0].length ?? 0))
      if (answer === 'fee') {
        order = id
        operation = label ? repeatedOperation(label[1]) : undefined
        limit = answer
      }
    }
  }
  if (!limit) {
    // A price or eligibility question changes the meaning of the next
    // bare number. Retire implicit write slots but leave submitted jobs
    // unchanged and let the regular knowledge route answer the question.
    if (
      consultation === 'fee' &&
      /^(?:请问)?(?:如果|要是|假如).{0,18}(?:撤回|撤销|取消).{0,22}(?:费|钱).{0,6}[吗么呢?？]/.test(text)
    ) {
      retireWriteSlots(session, info)
      return 'consult' as const
    }
    if (
      consultation &&
      !input.aliases &&
      !input.processing &&
      !input.withdrawal &&
      (!input.condition ||
        (consultation === 'fee' &&
          /要不要|需不需要|多少|费吗|费用吗|收不收|how much/i.test(text) &&
          !/先|再|才|只有|必须|否则|暂缓|先别|先不|only if|before|until/i.test(text)))
    ) {
      retireWriteSlots(session, info)
      if (consultation === 'fee' && input.condition) return 'consult' as const
    }
    return
  }
  const recent = (!order && anchor === previous.id ? context.focus() : context.planning.intents).filter(
    (i) =>
      (order ? i.entities.orderId === order : i.messageId === anchor) &&
      !i.topicClosed &&
      pendingWrite(session, i, pending) &&
      (!operation || i.type === operation || !!pending(session, i.id)?.includes(operation)),
  )
  if (recent.length === 1) {
    const owner = recent[0]
    if (limit === 'fee') info.orderClarification = { kind: 'condition', intentIds: [owner.id] }
    return scopedChange(
      [owner.id],
      undefined,
      owner.status === 'missing'
        ? '这项申请尚未提交，已停止补充信息。如需办理，请重新说明业务和完整订单号。'
        : undefined,
    )
  }
  // A short correction after a lookup cannot point back through that
  // lookup and revoke a different proposal. Nor is it a new submission.
  retireWriteSlots(session, info)
  if (recent.length > 1) return { clarification: clarifyWithdrawal }
  if (context.planning.intents.some((i) => pendingWrite(session, i, pending))) {
    return { clarification: '本次没有撤回或暂停已有申请。如需停止办理，请说明业务和完整订单号。' }
  }
  if (!consultation) return { clarification: unselected }
}

function blockClarification(blocked: Set<string> | undefined, plan: Plan, why: string) {
  plan.intent.status = 'blocked'
  plan.intent.reason = why
  plan.calls = []
  plan.steps.push(why)
  plan.waitMs = 0
  plan.reply = plan.model = plan.handoff = undefined
  return (blocked ?? new Set<string>()).add(plan.intent.id)
}

// Validate each write against open clarifications *after* matching its
// clause and order. An intervening lookup, an acknowledgement, or a second
// unqualified repeat cannot erase an earlier limit. Keep independent reads.
export function guardClarification(
  session: Session,
  context: Context,
  plans: Plan[],
  info: TurnCaseInfo,
  text: string,
  statusOf: (session: Session, intent: Intent, operation: string) => string | undefined,
  rules: IntentRule[],
  state?: State,
  search?: KnowledgeSearch,
  invalidQuote?: ReadonlySet<string>,
) {
  if (!context.previous) return
  // Several IDs can also collapse to a single clarification when the
  // question has one predicate or exceeds the read-splitting limit.
  if (plans.some((p) => p.intent.inquiryFor) && receiptBoundary(text, plans.length))
    retireWriteSlots(session, info)
  const choice = context.previous.caseInfo?.orderClarification
  // A side question does not make a later bare number an answer to
  // an older write slot. Keep only the read selector, never a result.
  if (
    choice?.kind === 'repeat' &&
    !info.orderClarification &&
    plans.every((p) => !p.handoff && (p.intent.type === 'knowledge.query' || p.intent.type === 'unknown'))
  )
    info.orderClarification = choice
  if (
    plans.length === 2 &&
    plans.every((p) => p.intent.feeDecision) &&
    state &&
    !session.sandbox &&
    !session.simulation?.sandbox &&
    plans.some(
      (p) =>
        !quotedOrder(
          session,
          p.intent.entities.orderId,
          p.externalOrder?.operation ?? p.calls.find((c) => isOrderWrite(c.id))?.id ?? '',
        ),
    )
  ) {
    for (const p of plans) blockClarification(undefined, p, staleQuote)
    return
  }
  let blocked: Set<string> | undefined
  for (const plan of plans) {
    const i = plan.intent
    if (i.parentIntentId && blocked?.has(i.parentIntentId)) {
      blocked = blockClarification(blocked, plan, '前置订单变更尚未确认。')
      continue
    }
    if (
      !i.ruleId ||
      !['matched', 'missing'].includes(i.status) ||
      !(
        isOrderWrite(i.type) ||
        isOrderWrite(i.capabilityId) ||
        plan.calls.some((c) => isOrderWrite(c.id)) ||
        plan.calls.some((c) => c.approval && i.risk === 'high')
      )
    )
      continue
    const input = plan.inputText ?? text
    const request = i.feeDecision ? input : text
    // Different business names remain separate requests. A second label
    // cannot, however, bypass a restriction on the very same mutation.
    const operation =
      plan.externalOrder?.operation ?? plan.calls.find((c) => isOrderWrite(c.id))?.id ?? mutation(i)
    if (operation) {
      const why = feeBlock(
        session,
        session.messages.lastIndexOf(context.previous),
        operation,
        i.entities.orderId,
        request,
        rules,
      )
      if (why) {
        blocked = blockClarification(blocked, plan, why)
        continue
      }
    }
    if (
      operation &&
      (invalidQuote?.has(i.entities.orderId) ||
        (i.feeDecision && (!state || session.sandbox || session.simulation?.sandbox) && !invalidQuote))
    ) {
      blocked = blockClarification(blocked, plan, staleQuote)
      continue
    }
    if (state && operation && i.status === 'matched') {
      const quote = quoteForRequest(
        state,
        session,
        session.messages.length - 1,
        operation,
        i.entities.orderId,
        request,
        search,
      )
      if (quote === staleQuote || (i.feeDecision && !quote && !invalidQuote)) {
        blocked = blockClarification(blocked, plan, staleQuote)
        continue
      }
      if (quote) i.feeQuote = quote.ref
    }
    if (!i.entities.shipping_status && operation) {
      const limited = session.intents.findLast(
        (p) =>
          p.ruleId !== i.ruleId &&
          !p.contextClosed &&
          (!p.entities.orderId || p.entities.orderId === i.entities.orderId) &&
          ((!!p.entities.shipping_status &&
            (p.status === 'missing'
              ? ruleOperation(p, rules) === operation
              : ['waiting_approval', 'queued', 'running', 'failed'].includes(
                  statusOf(session, p, operation) ?? '',
                ))) ||
            (p.status === 'blocked' &&
              ruleOperation(p, rules) === operation &&
              [unsupportedCondition, externalCondition, conditionChanged].includes(p.reason ?? ''))),
      )
      if (limited) {
        info.orderClarification = { kind: 'condition', intentIds: [limited.id] }
        blocked = blockClarification(blocked, plan, restateCondition)
        continue
      }
    }
    if (unconditionalRequest(text)) continue
    const before = session.messages.lastIndexOf(context.previous)
    for (let n = before; n >= 0; n--) {
      const message = session.messages[n]
      const barrier = message.caseInfo?.orderClarification
      if (message.role !== 'user' || barrier?.kind !== 'condition') continue
      const owner =
        barrier.intentIds?.length === 1
          ? session.intents.find((p) => p.id === barrier.intentIds![0])
          : undefined
      // A multi-step alias may record order.query as its first capability.
      // Use the actual step journal, including revoked steps, on both sides.
      if (
        owner &&
        (owner.ruleId !== i.ruleId || owner.type !== i.type) &&
        !(operation && statusOf(session, owner, operation)) &&
        !sameMutation(owner, i) &&
        (!operation || ruleOperation(owner, rules) !== operation)
      )
        continue
      const restricted = owner?.entities.orderId ?? orderNumbers(message.text)[0]
      const different = restricted && i.entities.orderId && i.entities.orderId !== restricted
      if (different && orderNumbers(input).includes(i.entities.orderId)) continue
      if (!different && i.entities.shipping_status) break
      // Confirming a quoted price answers only that prerequisite. Keep
      // checking for older shipment or other unresolved restrictions.
      if (
        owner &&
        !owner.entities.shipping_status &&
        acceptedFeeRequest(request, rules) &&
        submissionLimit(message.text) === 'fee'
      )
        continue
      // An explicit, qualified resubmission has already taken ownership.
      // The normal continuation logic may return its pending or final result.
      const authorized = session.intents.findLast(
        (p) =>
          p.type === i.type &&
          p.ruleId === i.ruleId &&
          p.entities.orderId === i.entities.orderId &&
          !!p.entities.shipping_status &&
          !p.contextClosed &&
          ['waiting_approval', 'executing', 'failed', 'completed'].includes(p.status),
      )
      if (
        authorized &&
        session.messages.findLastIndex((m) => m.role === 'user' && m.id === authorized.messageId) > n
      )
        break
      info.orderClarification = barrier
      blocked = blockClarification(blocked, plan, restateCondition)
      break
    }
  }
}

// An unqualified repeat after several answers does not authorize
// replaying either the last shipping card or a previously approved read.
// A bare number may select exactly one receipt from the referenced turn.
function chooseRepeatedInquiry(session: Session, context: Context, text: string, info: TurnCaseInfo) {
  const previous = context.previous
  if (!previous) return
  const choice = previous.caseInfo?.orderClarification
  if (choice?.kind === 'repeat') {
    const reference = orderReference(text)
    const ordinal = /^(?:第[一二三四五六七八1-8]|前|后|上|下)(?:一)?[笔单个项][。!.！ ]*$/.test(text)
    const fragment =
      reference.ambiguous && /^(?:订单号?|单号)?[a-z0-9 _-]+[。.!]?$/i.test(text.normalize('NFKC'))
    if (
      !ordinal &&
      !reference.slotOnly &&
      !fragment &&
      !correctedNumber(text) &&
      !repeatsInquiry(text, resumeKind(text))
    )
      return
    const ids = choice.intentIds
    if (
      ids &&
      ids.length >= 2 &&
      ids.length <= 8 &&
      new Set(ids).size === ids.length &&
      reference.ids.length === 1
    ) {
      const items = session.intents.filter((i) => ids.includes(i.id))
      const source = items[0]?.messageId
      const origin = session.messages.findIndex((m) => m.id === source && m.role === 'user')
      const same = items.filter((i) => i.entities.orderId === reference.ids[0])
      const [item] = same
      if (
        origin >= 0 &&
        origin < session.messages.indexOf(previous) &&
        session.messages.findLastIndex((m) => m.id === source) === origin &&
        session.intents.filter((i) => i.messageId === source && i.status !== 'provisional').length ===
          ids.length &&
        items.length === ids.length &&
        new Set(items.map((i) => i.id)).size === ids.length &&
        items.every((i) => i.messageId === source && i.status !== 'provisional') &&
        same.length === 1 &&
        item.type === 'order.query' &&
        item.inquiryFor &&
        item.status === 'completed' &&
        !item.contextClosed &&
        !item.topicClosed
      ) {
        return {
          inquiry: { operation: item.inquiryFor, orderId: reference.ids[0], address: item.entities.address },
          clarification: undefined,
        }
      }
    }
    info.orderClarification = choice
    return {
      clarification: '请一起说明要重查的业务和完整订单号，例如“查退款进度 SC20260518”或“查物流 SC20260519”。',
    }
  }
  if (choice || !repeatsInquiry(text, resumeKind(text))) return
  const items = session.intents.filter((i) => i.messageId === previous.id && i.status !== 'provisional')
  if (items.length < 2 || !items.some((i) => i.inquiryFor)) return
  // Also retire outstanding slots when replaying an old persisted turn.
  retireWriteSlots(session, info)
  info.orderClarification = { kind: 'repeat', intentIds: items.length <= 8 ? items.map((i) => i.id) : [] }
  return {
    clarification:
      '上一轮有多项结果。请提供要重查的申请订单号。同一订单有多项业务时，请一起说明业务和订单号。',
  }
}

// Decide which earlier requests this input changes before closing any of them.
// The caller owns task revocation; the offline planner has no task scheduler.
export function contextChange(
  session: Session,
  context: ReturnType<typeof turnContext>,
  agent: Agent,
  text: string,
  input: ReturnType<typeof classifyInput>,
  speech: Interruption,
  pendingCapabilities: Pending,
  info: TurnCaseInfo,
  statusOf: WriteStatus,
  receiptJobs?: (session: Session) => readonly Task[],
) {
  const { act, switching, parts } = input
  const normal = !switching && act === 'normal'
  const choice = context.previous?.caseInfo?.orderClarification
  if (!switching && !input.attached && act !== 'stop') {
    const pair = pairedWithdrawal(session, text, input.rules, statusOf, pendingCapabilities, receiptJobs)
    if (pair) return pair
    const mixed = mixedWithdrawal(session, text, input.rules, statusOf, pendingCapabilities, receiptJobs)
    if (mixed) {
      if (!('ids' in mixed) || !mixed.ids) return mixed
      return {
        ...scopedChange(mixed.ids, undefined, mixed.summary),
        retained: mixed.retained,
        readAfterDecision: mixed.read,
      }
    }
  }
  // The shared planner handles these in live, preview and evaluation.
  if (input.withdrawalRead) {
    retireWriteSlots(session, info)
    return
  }
  if (!switching && !input.attached && act !== 'stop' && unnamedWithdrawalInquiry(text)) {
    retireWriteSlots(session, info)
    return { clarification: '请说明要核对的业务和完整订单号。本次未撤回或提交申请。' }
  }
  if (!switching && !input.attached && (context.previous || session.aiIntentStart) && act !== 'stop') {
    // Resolve opposite instructions together before one clause can
    // become a fee refusal, or the other a fresh order change.
    if (
      choice?.kind === 'withdraw' &&
      /撤|保留|不是|继续/.test(text) &&
      /[,，。;；]|不是/.test(text) &&
      orderReference(text).ids.length === 2
    ) {
      const read = !input.condition && retainedRead(text, writeRules(text, input.rules))
      if (read) return resolveRead(session, choice, read, input.rules)
      const answer = answerWithdrawal(session, choice, input, pendingCapabilities, info, statusOf)
      if (answer === 'read') return
      if (answer) return answer
    }
    // A new, explicit selection owns its answer. An older unresolved
    // import for another service on the same order must not intercept it.
    if (choice?.kind !== 'withdraw') {
      const reviewed = missedWithdrawal(session, input, pendingCapabilities, info, statusOf)
      if (reviewed) return reviewed
    }
  }
  // A negative answer about the withdrawal itself must be resolved
  // before the fee and general stop handlers interpret it as a refusal.
  if (
    choice?.kind === 'withdraw' &&
    !switching &&
    !input.attached &&
    (/^(?:请)?先?别操作了?[。!！ ]*$/.test(text) ||
      (!/[,，。;；].+/.test(text) && /不是(?:想|要|让你|叫你)?撤/.test(text)))
  )
    return { clarification: '本次未撤回或新建申请，原申请仍有效。如需撤回，请明确业务和完整订单号。' }
  if (!switching && !input.attached && act !== 'stop') {
    // Parse self-contained decisions before interpreting a withdrawal.
    // A cancellation in clause one cannot take the authorization in
    // clause two as its object.
    const signals = input.text === text ? input.feeSignals : feeSignals(text)
    const decisions = signals?.parts && feeDecisions(text, input.rules, signals.parts)
    if (signals?.withdrawal) retireWriteSlots(session, info)
    if (decisions?.clarify)
      return scopedChange([], context.planning, '订单 ' + decisions.clarify + '，' + clarifyPayment)
    if (decisions && !decisions.revoke) {
      const { stop } = decisions
      if (!stop) return
      info.feeClarification = stop
      const matches = session.intents.filter(
        (i) =>
          i.entities.orderId === stop.orderId && pendingCapabilities(session, i.id)?.includes(stop.operation),
      )
      if (matches.length > 1) return { clarification: '请先明确要撤回的申请，未提交新的变更。' }
      return scopedChange(
        matches.map((i) => i.id),
        context.planning,
        matches.length ? undefined : '订单 ' + stop.orderId + ' 没有匹配的待处理请求。',
      )
    }
    const revoked = decisions?.revoke ?? (signals?.withdrawal ? revokedFee(text) : undefined)
    if (revoked) {
      const confirmed = (i: Intent) =>
        !!i.feeQuote ||
        confirmsFee(
          session.messages.find((m) => m.id === i.messageId && m.role === 'user')?.text ?? '',
          input.rules,
        )
      const matches = session.intents.filter(
        (i) =>
          (!revoked.orderId || i.entities.orderId === revoked.orderId) &&
          pendingCapabilities(session, i.id)?.some(
            (op) => isOrderWrite(op) && (!revoked.operation || revoked.operation === op),
          ) &&
          confirmed(i),
      )
      // A retained order constrains an omitted target. An unrelated
      // refund is never selected just because it happens to be unique.
      if (revoked.retainedOrderId) {
        const keep = revoked.operation === 'order.refund' ? 'order.cancel' : 'order.refund'
        if (
          matches.length !== 1 ||
          matches[0].entities.orderId !== revoked.retainedOrderId ||
          !session.intents.some(
            (i) =>
              i.entities.orderId === revoked.retainedOrderId &&
              pendingCapabilities(session, i.id)?.includes(keep) &&
              confirmed(i),
          )
        )
          return { clarification: '请明确要撤回费用授权的操作和完整订单号，尚未撤回申请。' }
      }
      // Only a uniquely identified, authorized journal entry can receive
      // a late withdrawal. Do not reopen the task or infer its outcome.
      if (!matches.length && revoked.orderId && !decisions) {
        const reviewing = session.intents.filter((i) => {
          const op = i.orderAttempt?.operation ?? i.type
          return (
            i.entities.orderId === revoked.orderId &&
            isOrderWrite(op) &&
            (!revoked.operation || revoked.operation === op) &&
            statusOf(session, i, op) === 'uncertain' &&
            confirmed(i)
          )
        })
        if (reviewing.length === 1)
          return {
            clarification: '操作已提交，结果尚未确认，无法确认是否撤回，请联系人工核实。',
            withdrawalNotice: reviewing[0].id,
          }
      }
      if (matches.length === 1) {
        const owner = matches[0]
        const operation = pendingCapabilities(session, owner.id)!.find(isOrderWrite)! as NonNullable<
          Intent['inquiryFor']
        >
        info.feeClarification = { operation, orderId: owner.entities.orderId, intentId: owner.id }
        return scopedChange([owner.id], decisions ? context.planning : undefined)
      }
      const clarification = matches.length
        ? '请说明要撤回费用授权的操作和完整订单号，尚未撤回申请。'
        : '未找到可撤回费用授权的待审申请，请核对订单和办理进度。'
      // A failed lookup must not swallow the other numbered clause.
      // Keep an empty withdrawal scope. Ambiguity allows only the read.
      if (decisions && (!matches.length || decisions.read))
        return scopedChange([], context.planning, '订单 ' + revoked.orderId + '，' + clarification)
      return { clarification }
    }
    if (
      (signals?.withdrawal && skipsFeeQuestion(text)) ||
      skipsPreviousFee(session, text, context.previous)
    ) {
      retireWriteSlots(session, info)
      return {
        clarification: '尚未提交变更。如接受本次手续费，请明确确认费用，并重新说明要办理的操作和完整订单号。',
      }
    }
    if (signals?.withdrawal) return { clarification: clarifyPayment }
    if (
      signals?.acceptance &&
      !input.limit &&
      unresolvedAcceptance(text, input.rules) &&
      !/[?？]|(?:多少|怎么收|是否|需要|能否|吗|问一下)/.test(text)
    ) {
      retireWriteSlots(session, info)
      return { clarification: clarifyFeeOrder }
    }
  }
  if (input.cue && !switching && act !== 'stop' && input.withdrawal === undefined) {
    if (input.limit?.report || renewedRequest(text)) return
    if (input.limit) {
      // Keep the verified operation and number even if no task is created.
      // A later alias or a repeated verb cannot reset the price condition.
      const fee = input.limit.feeFor ?? input.limit.target
      const related =
        fee &&
        session.intents.filter(
          (i) =>
            i.entities.orderId === fee.orderId &&
            !i.inquiryFor &&
            (pendingCapabilities(session, i.id)?.includes(fee.operation) ||
              ['waiting_approval', 'queued', 'running', 'completed', 'uncertain', 'verifying'].includes(
                statusOf(session, i, fee.operation) ?? '',
              )),
        )
      const extra = input.limit.combined ? { combined: true as const } : {}
      if (fee)
        info.feeClarification = {
          ...fee,
          ...extra,
          ...(related?.length === 1 && { intentId: related[0].id }),
        }
      else if (input.limit.unnumbered) info.feeWithoutOrder = { operation: input.limit.unnumbered, ...extra }
      if (input.limit.focusedHold && !input.attached && context.previous) {
        const focused = context
          .focus()
          .filter(
            (i) =>
              i.messageId === context.previous?.id &&
              !!i.entities.orderId &&
              !i.inquiryFor &&
              pendingCapabilities(session, i.id)?.some(isOrderWrite),
          )
        if (focused.length === 1) {
          const owner = focused[0]
          const actions = pendingCapabilities(session, owner.id)?.filter(isOrderWrite)
          if (actions?.length === 1) {
            info.feeClarification = {
              operation: actions[0] as NonNullable<Intent['inquiryFor']>,
              orderId: owner.entities.orderId,
              intentId: owner.id,
              ...extra,
            }
            return scopedChange([owner.id])
          }
        }
      }
      retireWriteSlots(session, info)
      const target = input.limit.target ?? (input.limit.negative && deniedOrder(text, input.rules))
      if (target) {
        const owners = session.intents.filter(
          (i) =>
            (target.orderId === undefined || i.entities.orderId === target.orderId) &&
            pendingCapabilities(session, i.id)?.includes(target.operation),
        )
        if (owners.length === 1) {
          // An unnumbered rejection can stop a single pending proposal
          // only when the immediately preceding price question explicitly
          // named its order and service. Never borrow a separate read's ID.
          const previous = context.previous
          const prior = context.planning.intents.at(-1)
          const service = prior?.feeContext?.service
          const ref =
            !target.orderId &&
            !input.limit.read &&
            previous &&
            prior?.messageId === previous.id &&
            service &&
            !input.attached &&
            activeFeeSource(context.planning, prior, text) &&
            orderReference(previous.text)
          const related =
            service &&
            ref &&
            !ref.ambiguous &&
            ref.ids.length === 1 &&
            ref.ids[0] === owners[0].entities.orderId &&
            (target.operation === 'order.refund'
              ? /退/.test(service)
              : target.operation === 'order.cancel'
                ? service === '取消订单'
                : service === '修改收货地址')
          if (target.orderId || related)
            return scopedChange([owners[0].id], input.limit.read ? context.planning : undefined)
        }
      }
      if (input.limit.read) return
      if (fee && related?.length) {
        return {
          clarification:
            '订单 ' +
            fee.orderId +
            ' 已有相关申请记录。本次未提交新的变更，也未撤回原申请。请联系人工核实费用和原申请状态。',
        }
      }
      return { clarification: input.limit.message }
    }
    const last = context.planning.intents.at(-1)
    const prior =
      context.previous &&
      last?.feeContext &&
      last.messageId === context.previous.id &&
      !last.contextClosed &&
      !last.topicClosed
        ? last
        : last?.status === 'provisional'
          ? context.focus().find((i) => i.feeContext)
          : undefined
    if (
      prior?.feeContext &&
      !input.attached &&
      (act === 'correct' || /不是/.test(text)) &&
      feeChange(text, prior.feeContext)
    )
      return
    const warning = feeClarification(text, !!prior)
    if (warning) {
      retireWriteSlots(session, info)
      return { clarification: warning }
    }
  }
  // parseSpeech has already separated negative verbs from positive
  // replacements. Check the named label, not the entire refused clause.
  if (!switching && input.aliases?.size) {
    const lower = text.toLowerCase()
    for (const { rule, targets } of input.aliases.values()) {
      const word = rule.keywords
        .map((k) => k.trim().toLowerCase())
        .filter((k) => k && lower.includes(k))
        .sort((a, b) => b.length - a.length)[0]
      if (!word) continue
      for (const id of targets.size ? targets : [undefined])
        if (aliasConflict(session, word, rule, id))
          return { clarification: '该业务名称的归属已变化，请说明原业务、完整订单号和申请顺序。本次未变更。' }
    }
  }
  if (choice?.kind === 'withdraw' && !switching && !input.processing && act !== 'stop' && !input.attached) {
    const answer = answerWithdrawal(session, choice, input, pendingCapabilities, info, statusOf)
    if (answer === 'read') return
    if (answer) return answer
  }
  if (!switching && (normal || act === 'correct')) {
    const answer = proposalAnswer(session, context, input, pendingCapabilities, info)
    if (answer === 'consult') return
    if (answer) return answer
  }
  const withdrawal =
    !switching &&
    input.withdrawal !== undefined &&
    selectWithdrawal(session, text, input.rules, statusOf, pendingCapabilities, {
      receiptJobs,
      position: input.withdrawal,
    })
  if (withdrawal) {
    if (typeof withdrawal === 'string') return { clarification: withdrawal }
    return scopedChange([withdrawal.id])
  }
  const repeating = context.previous?.caseInfo?.orderClarification?.kind === 'repeat'
  if (
    context.previous &&
    !switching &&
    ((repeating && act === 'correct') || (normal && (repeating || possibleResume.test(text))))
  ) {
    const request = chooseRepeatedInquiry(session, context, text, info)
    if (request) return request
  }
  if (
    !switching &&
    (input.processing ||
      context.previous?.caseInfo?.orderClarification?.intentIds ||
      (normal &&
        (text.startsWith('办') ||
          text.startsWith('再办') ||
          text.startsWith('急') ||
          text.startsWith('着急'))))
  ) {
    const processing = processingChange(session, context, input, info, statusOf, pendingCapabilities)
    if (processing) return processing
  }
  if (!switching && act === 'correct') {
    const submission = submissionChange(session, context, input, statusOf, pendingCapabilities)
    if (submission) return submission
  }
  // An answer to a missing order number can actually change the subject to
  // an earlier result. Retire only the unfinished application in focus.
  if (
    context.previous &&
    !switching &&
    act !== 'stop' &&
    (/^(?:先等等|先等一下|我?(?:之前|刚才|上次)?已(?:经)?(?:提交|申请)(?:过)?了)[。!.！ ]*$/.test(text) ||
      /^(?:(?:订单号?|单号)?\s*[a-z]{0,8}\d{3,24}[，, ]*)?(?:处理|提交|执行|办理|申请)(?:过|完)?了[吗没么][?？ ]*$/i.test(
        text,
      ) ||
      (/[不别]|\b(?:do|don)/i.test(text) && declinesSubmission(text)))
  ) {
    const ids = context
      .focus()
      .filter((i) => i.status === 'missing' && pendingWrite(session, i, pendingCapabilities))
      .map((i) => i.id)
    if (ids.length) return scopedChange(ids)
  }
  const split = normal && splitNegative(session.channel, context.previous?.text, text)
  const declining = normal && (split || input.declining)
  const addressed = declining && /\p{N}/u.test(text) ? orderNumbers(text) : undefined
  const clarification =
    normal && !declining && fragmentQuestion(session.channel, context.fragment, text, input.rules)
  if (clarification) return { clarification }
  if (!switching && act !== 'stop') {
    const previous = previousRequest(session, context, input, pendingCapabilities, info, statusOf)
    if (previous) return previous
  }
  const defer =
    !switching &&
    act === 'correct' &&
    input.condition &&
    /(?:先别|先不要|先不|暂缓|暂不)(?:处理|办理|执行|操作)/.test(text) &&
    !replacementText(text, parts)
  if (defer || (normal && (!declining || retractFocused(text)))) {
    const update = amendment(session, context, input, pendingCapabilities, info)
    if (update) return update
  }
  const scoped = declining
    ? new Set(
        context
          .focus()
          .filter(
            (i) =>
              i.status === 'missing' &&
              (!i.entities.orderId ||
                ((i.type === 'order.address' || i.capabilityId === 'order.address') &&
                  (!addressed || addressed.includes(i.entities.orderId)))) &&
              (/^(?:order|logistics)\./.test(i.type) || isOrderWrite(i.capabilityId)),
          )
          .map((i) => i.id),
      )
    : !switching && (act === 'correct' || act === 'normal')
      ? refusedIntents(text, session, pendingCapabilities, parts, input.aliases, context.focus)
      : undefined
  if (act !== 'stop' && act !== 'correct' && !switching && !scoped) return
  if (scoped?.size && input.condition && !replacementText(text, parts))
    info.orderClarification = { kind: 'condition', intentIds: [...scoped].slice(0, 8) }
  const correcting = !switching && !scoped && act === 'correct' && isCorrection(text, speech)
  const prior = correcting ? context.focus() : undefined
  const target = scoped ?? (prior ? new Set(prior.map((i) => i.id)) : undefined)
  // Even a blocked turn carries a topic boundary. Narrow only the revocation
  // targets when that boundary owns the planning context.
  const replacement =
    !switching && act === 'correct' && replacementText(text, parts)
      ? prior && !agent.topic?.enabled
        ? { ...session, intents: prior }
        : context.planning
      : undefined
  // If the customer just answered an unrelated question, a bare "no"
  // cannot select a pending order. Retire implicit slot filling without
  // touching a submitted task or cancelling another order's approval.
  const suspendUnfocused = declining && !scoped?.size && (split || negativeFragment(text))
  return {
    target,
    scoped,
    replacement,
    suspendUnfocused,
    all: act === 'stop' || !!switching,
    withdrawalSummary: undefined,
    clarification: undefined,
  }
}

export function closeContext(
  session: Session,
  change: Extract<ReturnType<typeof contextChange>, { all: boolean }>,
  journal?: import('../conversation.ts').IntentChange,
) {
  if (journal && !change.target) journal.boundary = change.all ? 'topic' : 'context'
  for (const i of session.intents) {
    if (change.target && !change.target.has(i.id)) {
      if (
        change.suspendUnfocused &&
        i.status === 'missing' &&
        !i.entities.orderId &&
        (isOrderWrite(i.type) || isOrderWrite(i.capabilityId))
      )
        retireContext(i, journal)
      continue
    }
    if (i.status === 'missing') {
      if (journal) {
        i.wasMissing = true
        if (change.target) (journal.closed ??= []).push(i.id)
      }
      i.status = 'cancelled'
    }
    // A context boundary would also hide earlier, unrelated requests.
    if (change.scoped) continue
    retireContext(i, change.target ? journal : undefined)
    if (i.topic && change.all) i.topicClosed = true
  }
}

export function recordIntent(
  session: Session,
  intent: Intent,
  messageId: string,
  superseded?: (prior: Intent) => void,
) {
  intent.messageId = messageId
  const previous =
    intent.resumesId && session.intents.findLast((p) => p.id === intent.resumesId && p.status === 'missing')
  if (previous) {
    if (previous.competing && !intent.competing) {
      for (const other of session.intents) {
        if (
          other.id === previous.id ||
          !other.competing ||
          other.status !== 'missing' ||
          other.messageId !== previous.messageId
        )
          continue
        other.status = 'cancelled'
        superseded?.(other)
      }
    }
    previous.status = 'cancelled'
    superseded?.(previous)
  }
  session.intents.push(intent)
}
