import { combinedTurnIntents, continuationIntents } from '../conversation.ts'
import { negativeFragment } from './refusal.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import { orderReference } from './orderReference.ts'
import { speechKey } from '../speech.ts'
import type { Intent, Message, Session, TurnCaseInfo } from '../shared.ts'
import type { Plan } from './intentPlan.ts'

// Resolve a durable reference, never a copy of the original tool input or
// result. An incomplete, foreign or forward reference cannot confer focus.
export function selectedIntents(session: Session, input: Message): Intent[] {
  const origin = input.caseInfo?.continuedFrom
  if (input.role !== 'user' || !origin) return []
  const at = session.messages.lastIndexOf(input)
  const start = session.messages.findIndex((m) => m.role === 'user' && m.id === origin)
  if (start < 0 || start >= at) return []
  const continued = continuationIntents(input.caseInfo, session.intents)
  return continued.length
    ? combinedTurnIntents(
        session.intents.filter((i) => i.messageId === input.id),
        continued,
      )
    : []
}

export const possibleResume = /[继接再eｅ]|[^\x00-\x7f\u4e00-\u9fff\uff01-\uff5e]/i

export function resumeKind(text: string) {
  // "Continue" and "resume" both end in E. Full-width Latin letters
  // normalize one-to-one, so an SC order ID alone cannot be a cue.
  // Let speechKey handle any other Unicode compatibility forms.
  if (!possibleResume.test(text)) return
  const key = speechKey(text).replace(/^(?:(?:麻烦你?|请你?|帮我|我想|给我|嗯嗯?|好[的吧]?|那就)){1,3}/, '')
  if (/^(?:继续|接着说|继续说|再说一遍|接着讲|继续讲|继续刚才的|continue|resume)$/.test(key)) return 'repeat'
  if (/^(?:继续|接着)/.test(key) || /^(?:please\s+)?(?:continue|resume)\b/i.test(text)) return 'named'
}

export function repeatsInquiry(text: string, kind: ReturnType<typeof resumeKind>) {
  return (
    kind === 'repeat' ||
    /^(?:(?:could|can) you )?(?:please )?(?:repeat that|say that again)[?.! ]*$/i.test(text.trim())
  )
}

const eligible = (i: Intent) =>
  !!i.messageId &&
  !i.contextClosed &&
  !i.topicClosed &&
  !['blocked', 'provisional', 'cancelled'].includes(i.status)

// Close unanswered slots only. Submitted tasks, their owners and delivery
// evidence are still required for explicit queries, withdrawals and dedup.
export function resumeAssistant(session: Session) {
  session.status = 'active'
  session.awaitingAiTurn = true
  session.aiIntentStart = session.intents.length
  for (const i of session.intents) if (i.status === 'missing') i.contextClosed = true
}

export function previousInput(session: Session, before = session.messages.length) {
  for (let n = before - 1; n >= 0; n--) {
    const m = session.messages[n]
    if (m.caseInfo?.humanOnly) return
    if (m.role === 'user' && !m.phoneControl && !m.caseInfo?.backchannel && !m.caseInfo?.playbackPause)
      return m
  }
}

const spoken = (channel: Session['channel']) =>
  channel === 'voice' || channel === 'avatar' || channel === 'phone'
const filler = /^(?:please|kindly|请|麻烦你?|帮我)[，。！？、,.;!?…\s]*$/i
const ending = /^(?:not|['‘’ʼ＇]?t|要)[，。！？、,.;!?…\s]*$/i

// Join only a split negative marker, never a business request or an ID.
export function splitNegative(channel: Session['channel'], previous: string | undefined, text: string) {
  if (!previous || !spoken(channel) || !ending.test(text)) return false
  const start = previous.replace(/[，。！？、,.;!?…\s]+$/, '')
  return /(?:\bdo|\bdon|不)$/i.test(start) && negativeFragment(start + ' ' + text)
}

// A separate "please" after a denial is not a new authorization. Stop at
// the first substantive utterance. This same boundary is used at approval.
export function fragmentPredecessor(
  session: Session,
  before = session.messages.length,
  last = previousInput(session, before),
) {
  if (!last || !spoken(session.channel)) return last?.text
  let cursor = last
  while (filler.test(cursor.text)) {
    if (cursor.caseInfo?.aiResumed) return last.text
    before = session.messages.lastIndexOf(cursor, before - 1)
    const previous = previousInput(session, before)
    if (!previous) return last.text
    cursor = previous
  }
  if (!cursor.caseInfo?.aiResumed && ending.test(cursor.text)) {
    const first = previousInput(session, session.messages.lastIndexOf(cursor, before - 1))
    if (first && splitNegative(session.channel, first.text, cursor.text))
      return first.text.replace(/[，。！？、,.;!?…\s]+$/, '') + ' ' + cursor.text
  }
  return cursor !== last && negativeFragment(cursor.text) ? cursor.text : last.text
}

function focusedIntents(session: Session, previous: Message | undefined, selected: Intent[]) {
  if (!previous) return []
  if (previous.caseInfo?.continuedFrom) {
    if (previous.caseInfo.continuedIntentIds !== undefined) return selected
    // Legacy continuations had a turn ID only. Never guess a sibling.
    const source = session.intents.filter((i) => i.messageId === previous.caseInfo?.continuedFrom)
    return source.length === 1 && eligible(source[0]) ? source : []
  }
  return session.intents.filter((i) => i.messageId === previous.id && eligible(i))
}

export function turnContext(journal: Session) {
  const session = journal.aiIntentStart
    ? { ...journal, intents: journal.intents.slice(journal.aiIntentStart) }
    : journal
  const previous = session.awaitingAiTurn ? undefined : previousInput(session)
  const selected = previous?.caseInfo?.continuedFrom
    ? selectedIntents(session, previous).filter(eligible)
    : []
  // Preserve the actual journal order. Only the planner sees a selected
  // intent as the recent one, including when answering a clarification.
  let planning = selected.length
    ? { ...session, intents: [...session.intents.filter((i) => !selected.includes(i)), ...selected] }
    : session
  const fragment = previous && fragmentPredecessor(session, session.messages.length, previous)
  // A response about two distinct orders does not put either one in
  // focus for a new implicit write. An explicit selection restores focus.
  const recent = selected.length
    ? undefined
    : session.intents.findLast((i) => eligible(i) && i.status !== 'unknown')
  if (selected.length > 1 || recent?.entities.orderId) {
    const origin = selected.length
      ? previous
      : recent?.messageId === previous?.id
        ? previous
        : session.messages.findLast((m) => m.role === 'user' && m.id === recent?.messageId)
    // Filler turns have no order intent of their own. Consult the same
    // business turn that would otherwise supply an implicit order.
    if (origin && (origin.caseInfo?.continuedFrom || /[0-9０-９][^0-9０-９]+[0-9０-９]/.test(origin.text))) {
      const sources = selected.length
        ? selected
        : origin.caseInfo?.continuedFrom
          ? selectedIntents(session, origin).filter(eligible)
          : session.intents.filter((i) => i.messageId === origin.id && eligible(i))
      const ids = new Set(sources.map((i) => i.entities.orderId).filter(Boolean))
      if (ids.size > 1) planning = { ...planning, ambiguousOrderFocus: true }
    }
  }
  return {
    previous,
    planning,
    selected,
    fragment,
    focus() {
      return focusedIntents(session, previous, selected)
    },
  }
}

type Resolution =
  | { kind: 'reuse'; intents: Intent[]; filled?: Intent }
  | { kind: 'closed' }
  | { kind: 'clarify'; choice: NonNullable<TurnCaseInfo['continuationChoice']> }
  | { kind: 'split' }
  | { kind: 'plan' }

const plan: Resolution = { kind: 'plan' }
export const unavailableContinuation =
  '该操作已撤销或无法继续，本次未重复提交。如需重新办理，请明确说明操作和订单号。'
export const addressConflict =
  '这笔订单已有另一项改址申请尚未处理完毕。请先核实或撤回原申请，本次未提交新的地址。'
const orderWrite = (i: Intent) => isOrderWrite(i.type) || isOrderWrite(i.capabilityId)

export function recordContinuation(info: TurnCaseInfo, result: Extract<Resolution, { kind: 'reuse' }>) {
  if (result.filled) result.filled.status = 'cancelled'
  info.continuedFrom = result.intents[0].messageId
  info.continuedIntentIds = result.intents.map((i) => i.id)
}

// Intent.capabilityId describes the first node only. An order change
// can appear later, while a different branch can stop after that same
// lookup. Ask the caller for the specific action in its own journal.
type WriteStatus = (session: Session, intent: Intent, operation: string) => string | undefined

const unresolvedAddress = new Set([
  'created',
  'waiting_approval',
  'queued',
  'paused',
  'running',
  'verifying',
  'uncertain',
])

// A completed address is only the latest known destination. A separate
// request still awaiting a decision may change it, even when that request
// predates the receipt. Check all open owners before reusing any receipt.
function externalAddress(session: Session, request: Intent, statusOf: WriteStatus) {
  let pending: Intent | undefined
  let latest: Intent | undefined
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const prior = session.intents[n]
    if (prior.entities.orderId !== request.entities.orderId) continue
    const status = statusOf(session, prior, 'order.address')
    if (status === 'completed') latest ??= prior
    if (!status || !unresolvedAddress.has(status)) continue
    if (prior.entities.address !== request.entities.address) return addressConflict
    if (!pending || status === 'uncertain') pending = prior
  }
  if (pending) return pending
  if (latest?.entities.address === request.entities.address) return latest
}

// Find the mutation, if any, across the whole compiled route. A query
// node can precede the actual mutation; an external binding wins.
function scheduledWrite(plan: Plan) {
  if (plan.externalOrder?.operation != null) return plan.externalOrder.operation
  for (let n = 0; n < plan.calls.length; n++) {
    const id = plan.calls[n].id
    if (isOrderWrite(id)) return id
  }
}

function existingWrite(session: Session, plan: Plan, statusOf: WriteStatus) {
  const request = plan.intent
  if (request.status !== 'matched' || !request.entities.orderId) return
  const write = scheduledWrite(plan)
  if (!write) return
  if (plan.externalOrder && write === 'order.address') return externalAddress(session, request, statusOf)
  return writeOwner(session, plan, statusOf, write)
}

function writeOwner(session: Session, plan: Plan, statusOf: WriteStatus, write: string) {
  const request = plan.intent
  return session.intents.findLast((i) => {
    // Changing a rule alias or the proposed address cannot settle an
    // outstanding external action. Look up the actual operation journal.
    if (plan.externalOrder && i.entities.orderId === request.entities.orderId) {
      const previous = statusOf(session, i, write)
      if (previous === 'uncertain') return true
      if (
        i.entities.address === request.entities.address &&
        (previous === 'completed' ||
          previous === 'waiting_approval' ||
          previous === 'queued' ||
          previous === 'running' ||
          previous === 'verifying')
      )
        return true
    }
    if (
      (!eligible(i) && !(i.status === 'cancelled' && i.messageId && !i.contextClosed && !i.topicClosed)) ||
      i.type !== request.type ||
      i.ruleId !== request.ruleId ||
      i.entities.orderId !== request.entities.orderId ||
      i.entities.address !== request.entities.address
    )
      return false
    const status = statusOf(session, i, write)
    if (!status || status === 'cancelled') return false
    // A completed lookup is not an order receipt. Conversely, failure
    // of a later lookup cannot undo a refund already committed.
    if (status === 'completed') return write === 'order.refund' || write === 'order.cancel'
    if (i.status === 'cancelled') return false
    if (request.entities.shipping_status && i.entities.shipping_status !== request.entities.shipping_status)
      return false
    if (status === 'failed')
      return !!i.entities.shipping_status && (plan.inheritedCondition || !request.entities.shipping_status)
    return true
  })
}

// Reuse original owners, including independent fee confirmations,
// after revocations, including for attached messages and corrected clauses.
// Do not manufacture a successful prerequisite for a dependent operation.
export function reusePendingWrite(
  session: Session,
  plans: Plan[],
  info: TurnCaseInfo,
  allowed: (i: Intent) => boolean,
  statusOf: WriteStatus,
) {
  let reference: Plan | undefined
  let replaced: string | undefined
  let unavailable: Set<string> | undefined
  for (let index = 0; index < plans.length; index++) {
    const plan = plans[index]
    const { intent } = plan
    const dependent = intent.parentIntentId && unavailable?.has(intent.parentIntentId)
    const pending = dependent ? undefined : existingWrite(session, plan, statusOf)
    if (!dependent && !pending) continue
    ;(unavailable ??= new Set()).add(intent.id)
    if (pending && pending !== addressConflict && allowed(pending)) {
      const filled = intent.resumesId
        ? session.intents.find((i) => i.id === intent.resumesId && i.status === 'missing')
        : undefined
      if (reference && reference.intent.messageId === pending.messageId) {
        info.continuedIntentIds?.push(pending.id)
      } else if (!reference) recordContinuation(info, { kind: 'reuse', intents: [pending], filled })
      else {
        // Different source turns cannot share one continuation pointer.
        delete info.continuedFrom
        delete info.continuedIntentIds
      }
      replaced = intent.id
      reference = {
        intent: pending,
        calls: [],
        waitMs: 0,
        steps: ['续接 · ' + pending.type],
        reply: '引用原任务，本轮未重复提交。',
      }
      reference.reused = true
      plans[index] = reference
    } else {
      if (reference && intent.parentIntentId === replaced) intent.parentIntentId = reference.intent.id
      intent.status = 'blocked'
      intent.reason = dependent
        ? '前置操作尚未完成，不能重复提交。'
        : pending === addressConflict
          ? addressConflict
          : unavailableContinuation
      plans[index] = { intent, calls: [], waitMs: 0, steps: [intent.reason] }
    }
  }
  return reference
}

// Planning a named continuation cannot borrow the newest order number. The
// matcher sees only entities supplied by this utterance. A later explicit
// order number may answer a disambiguation without creating a new operation.
export function resolveResume(
  session: Session,
  context: ReturnType<typeof turnContext>,
  text: string,
  plans: Plan[],
  statusOf: WriteStatus,
  facts?: {
    text: string
    resume: ReturnType<typeof resumeKind>
    reference: ReturnType<typeof orderReference>
  },
): Resolution {
  if (facts?.text !== text) facts = undefined
  const kind = facts ? facts.resume : resumeKind(text)
  const choice = context.previous?.caseInfo?.continuationChoice
  const request = plans[0].intent
  // Receipts share the read rule with order cards but never the result.
  // Re-evaluate access and current evidence instead of replaying a card.
  if (plans.length === 1 && request.inquiryFor) return plan
  // An operator may cancel a trailing lookup after the write committed.
  // Resolve an immediate, unambiguous demonstrative to that receipt only.
  // Never let skipping a cancelled aggregate select an older order.
  if (
    plans.length === 1 &&
    !choice &&
    context.previous &&
    !context.previous.caseInfo?.continuedFrom &&
    (request.type === 'order.refund' || request.type === 'order.cancel') &&
    (request.status === 'matched' || request.status === 'missing') &&
    /刚才(?:的)?那(?:一)?(?:笔|单)/.test(text) &&
    !/另|其他|换|[0-9０-９]/.test(text)
  ) {
    const source = session.intents.filter((i) => i.messageId === context.previous?.id)
    const [prior] = source
    if (
      source.length === 1 &&
      prior.status === 'cancelled' &&
      !prior.contextClosed &&
      !prior.topicClosed &&
      prior.type === request.type &&
      prior.ruleId === request.ruleId &&
      statusOf(session, prior, request.type) === 'completed'
    )
      return { kind: 'reuse', intents: [prior] }
  }
  const filling = plans.length === 1 && request.resumesId && orderWrite(request)
  // A repeated request for the same pending mutation is a reference to
  // its approval, even when the caller omits “continue”. Never treat a
  // changed address, an added condition or a different ID as that request.
  if (
    plans.length === 1 &&
    (plans[0].externalOrder?.operation === 'order.address' ||
      (kind !== 'repeat' && !choice && (!kind || request.entities.orderId)))
  ) {
    const pending = existingWrite(session, plans[0], statusOf)
    // Let the common write pass block only this action and its children.
    if (pending === addressConflict) return plan
    if (pending) return { kind: 'reuse', intents: [pending] }
  }
  if (!kind && !choice && !filling) return plan
  return resolveSelection(session, context, text, plans, statusOf, {
    kind,
    choice,
    request,
    filling: !!filling,
    reference: facts?.reference ?? orderReference(text),
  })
}

// Only continuations and slot replies need to capture the prior journal
// and the selection predicates. Keep the common new-turn path above lean.
function resolveSelection(
  session: Session,
  context: ReturnType<typeof turnContext>,
  text: string,
  plans: Plan[],
  statusOf: WriteStatus,
  selection: {
    kind: ReturnType<typeof resumeKind>
    choice: TurnCaseInfo['continuationChoice']
    request: Intent
    filling: boolean
    reference: ReturnType<typeof orderReference>
  },
): Resolution {
  const {
    kind,
    choice,
    request,
    filling,
    reference: { ids: orderIds, slotOnly, ambiguous },
  } = selection
  const answer =
    choice &&
    (slotOnly ||
      (plans.length === 1 &&
        orderIds.length === 1 &&
        request.type === choice.type &&
        request.ruleId === choice.ruleId &&
        orderWrite(request)))
  const filled =
    filling && slotOnly
      ? session.intents.find(
          (i) => i.id === request.resumesId && i.status === 'missing' && !i.entities.orderId,
        )
      : undefined
  if (!kind && !answer && !filled) return plan
  // A broken reference is neither a new business request nor permission
  // to resume the most recent job. Only the immediate answer may resolve it.
  if (kind && ambiguous) {
    if (plans.length !== 1 || request.status !== 'missing' || !request.ruleId) return { kind: 'split' }
    return { kind: 'clarify', choice: { type: request.type, ruleId: request.ruleId, incompleteOrder: true } }
  }
  if (kind === 'repeat' && choice?.incompleteOrder) return { kind: 'clarify', choice }
  if (kind === 'repeat' && !choice) {
    const intents = context.focus()
    if (new Set(intents.map((i) => i.messageId)).size > 1) return { kind: 'split' }
    return intents.length ? { kind: 'reuse', intents } : plan
  }
  // Never resubmit a previously requested operation just because a second
  // clause prevented an exact one-to-one match. Keep the whole plan inert.
  if (plans.length !== 1 || orderIds.length > 1) {
    if (
      plans.some((p) =>
        session.intents.some(
          (i) =>
            eligible(i) &&
            i.type === p.intent.type &&
            (!p.intent.entities.orderId || p.intent.entities.orderId === i.entities.orderId),
        ),
      )
    )
      return { kind: 'split' }
    return plan
  }
  if (!orderIds.length && /另(?:外|一|.*单)|其他|别的|换一|\b(?:another|different)\b/i.test(text)) return plan
  const picking = choice && (answer || kind === 'repeat')
  if (
    !picking &&
    (request.status === 'blocked' || request.type === 'unknown' || request.type === 'knowledge.query')
  )
    return plan
  const { type, ruleId } = picking ? choice : request
  const entities =
    picking && (slotOnly || !answer) ? (answer ? { orderId: orderIds[0] } : {}) : request.entities
  const requestedWrite = scheduledWrite(plans[0])
  const matches = (i: Intent) =>
    eligible(i) &&
    i.type === type &&
    i.inquiryFor === request.inquiryFor &&
    i.ruleId === ruleId &&
    (!requestedWrite || i.status === 'missing' || !!statusOf(session, i, requestedWrite)) &&
    Object.entries(entities).every(([k, v]) => i.entities[k] === v)
  const focused = context.selected.filter(matches)
  if (focused.length === 1) return { kind: 'reuse', intents: focused, filled }
  const interrupted = new Set(
    session.messages.filter((m) => m.role === 'user' && m.caseInfo?.interrupted).map((m) => m.id),
  )
  const candidates = session.intents.filter(
    (i) =>
      matches(i) &&
      (i.messageId === context.previous?.id ||
        interrupted.has(i.messageId!) ||
        ['missing', 'waiting_approval', 'executing'].includes(i.status)),
  )
  if (candidates.length === 1) return { kind: 'reuse', intents: candidates, filled }
  // An intervening turn must not turn a continuation into a second write.
  // Retain only a verified prior result. Never reopen a cancelled request.
  if (!candidates.length && (isOrderWrite(type) || orderWrite(request)) && orderIds.length === 1) {
    const earlier = session.intents.findLast(
      (i) =>
        i.type === type &&
        i.entities.orderId === orderIds[0] &&
        i.status !== 'provisional' &&
        i.status !== 'missing' &&
        i.status !== 'blocked',
    )
    if (earlier) {
      // A fresh, qualified application after an explicit clarification
      // owns its number. A bare number alone cannot revive a cancelled job.
      if (
        filled?.entities.shipping_status &&
        filled.entities.shipping_status === request.entities.shipping_status &&
        earlier.status === 'cancelled' &&
        earlier.ruleId === filled.ruleId &&
        !choice &&
        filled.messageId &&
        earlier.messageId
      ) {
        const from = session.messages.findIndex((m) => m.role === 'user' && m.id === earlier.messageId)
        const to = session.messages.findIndex((m) => m.role === 'user' && m.id === filled.messageId)
        if (
          from >= 0 &&
          to > from &&
          session.messages
            .slice(from + 1, to)
            .some(
              (m) =>
                m.role === 'user' &&
                m.caseInfo?.orderClarification?.kind === 'condition' &&
                m.caseInfo.orderClarification.intentIds?.includes(earlier.id),
            )
        )
          return plan
      }
      // An explicit continuation of a failed external attempt reads its
      // receipt. Only a new application can request a fresh approval.
      const priorFailure =
        earlier.status === 'failed' &&
        plans[0].externalOrder &&
        statusOf(session, earlier, plans[0].externalOrder.operation) === 'failed'
      if (
        (priorFailure || ['completed', 'uncertain', 'partial'].includes(earlier.status)) &&
        matches(earlier)
      )
        return { kind: 'reuse', intents: [earlier], filled }
      return { kind: 'closed' }
    }
  }
  // Only an explicit new number can create a new request after an incomplete
  // reference. A terminal, removed or otherwise ineligible job is never retried.
  if (
    answer &&
    choice.incompleteOrder &&
    request.type === type &&
    request.ruleId === ruleId &&
    !session.intents.some((i) => i.type === type && i.entities.orderId === orderIds[0])
  )
    return plan
  if (candidates.length > 1 || picking) return { kind: 'clarify', choice: { type, ruleId } }
  return plan
}
