import { continuationIntents } from '../conversation.ts'
import { speechKey } from '../speech.ts'
import type { Intent, Message, Session } from '../shared.ts'
import type { Plan } from './intentPlan.ts'

// Resolve a durable reference, never a copy of the original tool input or
// result. An incomplete, foreign or forward reference cannot confer focus.
export function selectedIntents(session: Session, input: Message): Intent[] {
  const origin = input.caseInfo?.continuedFrom
  if (input.role !== 'user' || !origin) return []
  const at = session.messages.lastIndexOf(input)
  const start = session.messages.findIndex((m) => m.role === 'user' && m.id === origin)
  if (start < 0 || start >= at) return []
  return continuationIntents(input.caseInfo, session.intents)
}

export function resumeKind(text: string) {
  const key = speechKey(text).replace(/^(?:(?:麻烦你?|请你?|帮我|我想|给我)){1,3}/, '')
  if (/^(?:继续|接着说|继续说|再说一遍|接着讲|继续讲|继续刚才的|continue|resume)$/.test(key)) return 'repeat'
  if (/^(?:继续|接着)/.test(key) || /^(?:please\s+)?(?:continue|resume)\b/i.test(text)) return 'named'
}

const eligible = (i: Intent) =>
  !!i.messageId &&
  !i.contextClosed &&
  !i.topicClosed &&
  !['blocked', 'provisional', 'cancelled'].includes(i.status)

export function turnContext(session: Session) {
  const previous = session.messages.findLast(
    (m) => m.role === 'user' && !m.phoneControl && !m.caseInfo?.backchannel && !m.caseInfo?.playbackPause,
  )
  const selected = previous ? selectedIntents(session, previous).filter(eligible) : []
  // Preserve the actual journal order. Only the planner sees a selected
  // intent as the recent one, including when answering a clarification.
  const planning = selected.length
    ? { ...session, intents: [...session.intents.filter((i) => !selected.includes(i)), ...selected] }
    : session
  function focus() {
    if (!previous) return []
    if (previous.caseInfo?.continuedFrom) {
      if (previous.caseInfo.continuedIntentIds !== undefined) return selected
      // Legacy continuations had a turn ID only. Never guess a sibling.
      const source = session.intents.filter((i) => i.messageId === previous.caseInfo?.continuedFrom)
      return source.length === 1 && eligible(source[0]) ? source : []
    }
    return session.intents.filter((i) => i.messageId === previous.id && eligible(i))
  }
  return { previous, planning, focus, selected }
}

type Resolution =
  | { kind: 'reuse'; intents: Intent[] }
  | { kind: 'clarify'; type: string; ruleId?: string }
  | { kind: 'split' }
  | { kind: 'plan' }

const plan: Resolution = { kind: 'plan' }

// Planning a named continuation cannot borrow the newest order number. The
// matcher sees only entities supplied by this utterance. A later explicit
// order number may answer a disambiguation without creating a new operation.
export function resolveResume(
  session: Session,
  context: ReturnType<typeof turnContext>,
  text: string,
  plans: Plan[],
  orderIds: string[],
): Resolution {
  const kind = resumeKind(text)
  const choice = context.previous?.caseInfo?.continuationChoice
  const answer =
    choice &&
    orderIds.length === 1 &&
    /^(?:订单(?:编?号)?|单号|#)?(?:为|是|:|：)?[a-z0-9_-]{3,37}$/i.test(speechKey(text))
  if (!kind && !answer) return plan
  if (kind === 'repeat' && !choice) {
    const intents = context.focus()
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
  const request = plans[0].intent
  const picking = choice && (answer || kind === 'repeat')
  if (
    !picking &&
    (request.status === 'blocked' || request.type === 'unknown' || request.type === 'knowledge.query')
  )
    return plan
  const { type, ruleId } = picking ? choice : request
  const entities = picking ? (answer ? { orderId: orderIds[0] } : {}) : request.entities
  const matches = (i: Intent) =>
    eligible(i) &&
    i.type === type &&
    i.ruleId === ruleId &&
    Object.entries(entities).every(([k, v]) => i.entities[k] === v)
  const focused = context.selected.filter(matches)
  if (focused.length === 1) return { kind: 'reuse', intents: focused }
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
  if (candidates.length === 1) return { kind: 'reuse', intents: candidates }
  if (candidates.length > 1 || picking) return { kind: 'clarify', type, ruleId }
  return plan
}
