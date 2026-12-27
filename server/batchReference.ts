import type { Session } from '../conversation.ts'

export type BatchReference = {
  scope: 'counted' | 'remaining'
  count?: number
  operation: 'order.refund' | 'order.cancel'
}

export type BatchParseResult = BatchReference | 'ambiguous-operation' | undefined

const countWords: Record<string, number> = {
  两: 2,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
}
const unit = '笔|件|个|单|张|份'
// A counted batch reference: “那两笔 / 这三件 / 两单”. Only counts of two
// and above are batches; “一” is deliberately excluded so singular
// references such as “另一单 / 下一单 / 第一单” keep their existing
// single-order handling instead of being mistaken for a batch.
const counted = new RegExp('(?:那|这)?\\s*([两二三四五])\\s*(?:' + unit + ')')
// A remaining/scope reference. “剩下/其余” inherently mean all remaining
// items. “其他/其它” is a batch scope only as the “的” pronoun (其他的)
// or with an explicit all marker; “其他订单” is a singular other-order
// reference and must keep the existing missing-slot handling.
const restAll = /剩下的?|其余的?/
const otherPronoun = /其[他它]的/
const otherWithAll = /其[他它][^。.！!]{0,6}(?:都|一起|一块儿)/
const isRemainingScope = (text: string) =>
  restAll.test(text) || otherPronoun.test(text) || otherWithAll.test(text)
const refund = /退款|退货|退费|refund/i
const cancel = /取消订单|撤单|取消|cancel/i
// A bare “退了/退掉” cannot distinguish a refund from a cancellation.
const vagueReturn = /退了|退掉|退\s*[。.！!]?\s*$/

export function parseBatchReference(text: string): BatchParseResult {
  const countedMatch = counted.exec(text)
  const isRemaining = isRemainingScope(text)
  if (!countedMatch && !isRemaining) return undefined
  let operation: BatchReference['operation'] | undefined
  const hasRefund = refund.test(text)
  const hasCancel = cancel.test(text)
  // A shared batch pronoun cannot distribute two different write operations
  // across an unknown set of orders. Require an explicit per-order command.
  if (hasRefund && hasCancel) return 'ambiguous-operation'
  if (hasRefund) operation = 'order.refund'
  else if (hasCancel) operation = 'order.cancel'
  if (!operation) {
    // The batch scope is clear, but the operation word is ambiguous.
    if (vagueReturn.test(text)) return 'ambiguous-operation'
    return undefined
  }
  if (countedMatch) {
    return { scope: 'counted', count: countWords[countedMatch[1]], operation }
  }
  return { scope: 'remaining', operation }
}

// Distinct orders explicitly identified by a completed read or a live business
// request. Status-only follow-ups and abandoned/invalid hypotheses do not
// establish a new batch target. A completed read remains a valid pronoun
// source; the independently planned write still needs its own approval.
export function recentOrderIds(session: Session): string[] {
  const ids: string[] = []
  const excluded = new Set(['provisional', 'cancelled', 'unknown', 'blocked', 'missing'])
  for (const intent of session.intents) {
    const id = intent.entities?.orderId
    if (
      typeof id !== 'string' ||
      !id ||
      intent.inquiryFor ||
      intent.contextClosed ||
      intent.topicClosed ||
      excluded.has(intent.status)
    )
      continue
    const at = ids.indexOf(id)
    if (at >= 0) ids.splice(at, 1)
    ids.push(id)
  }
  return ids
}

// A new batch request must not create a competing write beside an application
// that is still awaiting review, queued, paused, running or uncertain. A
// completed/failed historical request does not prohibit a fresh application.
export function hasActiveBatchWrite(session: Session, orderId: string) {
  const terminal = new Set(['completed', 'failed', 'cancelled'])
  return session.intents.some(
    (intent) =>
      intent.entities.orderId === orderId &&
      intent.orderAttempt &&
      !intent.inquiryFor &&
      !intent.contextClosed &&
      !intent.topicClosed &&
      !terminal.has(intent.status),
  )
}

// Resolve the concrete target orders. Returns undefined when the context
// does not contain enough known orders, so the caller can ask for IDs
// instead of guessing or binding the wrong orders.
export function resolveBatchOrders(session: Session, reference: BatchReference): string[] | undefined {
  const recent = recentOrderIds(session)
  if (reference.scope === 'remaining') {
    return recent.length ? recent : undefined
  }
  const count = reference.count ?? 0
  if (count < 1 || recent.length < count) return undefined
  return recent.slice(recent.length - count)
}

// Explicit, unambiguous per-order input used to replan each target.
export function batchOrderInput(operation: BatchReference['operation'], orderId: string): string {
  return (operation === 'order.refund' ? '申请退款 ' : '取消订单 ') + orderId
}
