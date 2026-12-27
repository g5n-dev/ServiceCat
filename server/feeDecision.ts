import { revocationCue, revokedFee, otherCancellationObject } from './feeWithdrawal.ts'
import { feeDecisionParts } from '../feeDecision.ts'
import type { IntentRule, Session, Message } from '../shared.ts'
import { confirmsFee } from './orderConsultation.ts'
import { orderCondition } from './orderCondition.ts'
import { orderReference } from './orderReference.ts'

export const clarifyFeeOrder = '请分别说明接受的手续费、要办理的操作和完整订单号。未提交新的变更。'

// The only exception to the competing-write rule consists of two
// independently confirmed, numbered requests. No implicit “both”, shared
// decision, free-form override, unfinished slot, or third action.
export function feeDecisions(text: string, rules: IntentRule[], parts = feeDecisionParts(text)) {
  if (!parts) return
  const requests = []
  let revoke: ReturnType<typeof revokedFee>
  let clarify: string | undefined
  let read: (typeof parts)[number] | undefined
  let stop: { orderId: string; operation: 'order.refund' | 'order.cancel' } | undefined
  for (const p of parts) {
    const reference = orderReference(p.input)
    if (reference.ambiguous || reference.ids.length !== 1 || reference.ids[0] !== p.orderId) return
    if (confirmsFee(p.input, rules)) {
      requests.push(p)
      continue
    }
    if (revocationCue(p.input)) {
      if (revoke) return
      revoke = revokedFee(p.input)
      if (!revoke || revoke.orderId !== p.orderId) {
        clarify = p.orderId
        revoke = undefined
      }
      continue
    }
    if (
      /^(?:请)?(?:查|查一下|查询)(?:(?:订单|物流)\s*SC\d{8}|\s*SC\d{8}\s*的(?:物流|订单))[。！!.]?$/i.test(
        p.input,
      )
    ) {
      read = p
      continue
    }
    const hold =
      /^(?:请)?(?:不要|先别|暂停|撤回)(?:申请|办理)?(退款|取消订单)(?:申请)?\s*SC\d{8}[。！!.]?$/i.exec(
        p.input,
      )
    const operation =
      hold?.[1] ??
      /^(退款|取消订单)\s*SC\d{8}\s*(?:先别办|暂停办理|先不办理|不办了)[。！!.]?$/i.exec(p.input)?.[1]
    if (stop || !operation) return
    stop = { orderId: p.orderId, operation: operation === '退款' ? 'order.refund' : 'order.cancel' }
  }
  // Keep an independently numbered, read-only request when payment
  // language in the other clause needs clarification. Never allow a
  // write, or infer a withdrawal, from such a pair.
  if (clarify) return read ? { requests: [], read, clarify, revoke: undefined, stop: undefined } : undefined
  if (requests.length || (revoke && read)) return { requests, stop, read, revoke }
}

// A customer may independently accept fees without a prior answer.
// A reference to *our earlier quote* must have a verifiable antecedent.
export function refersToQuote(input: string) {
  return /报价|(?:你(?:们)?刚才给的|你刚说的|之前的)(?:费用|手续费)|刚才的(?:费用|手续费|收费)|刚才问的(?:费用|手续费)|原(?:费用|手续费)/.test(
    input,
  )
}

// Amounts, place qualifiers and a changed order must never degrade to an
// ordinary unqualified imperative when they fail the exact grammar.
export function feeSignals(text: string) {
  // Only syntax may survive a replay hit. Every withdrawal, alias,
  // amount condition and live quote is rechecked against its own turn.
  if (!/[费价元撤取收扣付]|块钱|fee|不再授权|不算了|revoke|withdraw|cancel/i.test(text)) return
  const parts = feeDecisionParts(text)
  const withdrawal = revocationCue(text)
  const other = otherCancellationObject(text)
  const prior = refersToQuote(text)
  const acceptance =
    /(?:接受|同意|认可|确认|按照?|依照|就按|授权).{0,22}(?:价|手续费|费用|收费|扣费|元|块钱)|(?:报价|价格|手续费|费用|收费|扣费).{0,10}(?:已确认|同意了|接受了|没问题)|收.{1,8}(?:元|块钱)就行|(?:accept the fee|fee is fine|fees? confirmed)/i.test(
      text,
    )
  if (parts || withdrawal || prior || acceptance || other)
    return { parts, withdrawal, prior, acceptance, other }
}

export function unresolvedAcceptance(text: string, rules: IntentRule[]) {
  if (
    !/退款|取消订单|退货|返款|refund|cancel/i.test(text) &&
    !rules.some((r) => r.enabled && r.risk === 'high' && r.keywords.some((k) => k && text.includes(k)))
  )
    return false
  // Preserve the original conditional-order response and its durable
  // restriction. An unverified condition can never be treated as consent.
  return !confirmsFee(text, rules) && orderCondition(text) !== 'unsupported'
}

export function hasFeeAntecedent(session: Session | undefined) {
  return session?.intents.some((i) => i.feeContext)
}

// A bare '先不问了' only has a fee subject immediately after a matching
// quotation. Never turn it into permission, or borrow another order's fee.
export function skipsPreviousFee(session: Session, text: string, previous?: Message) {
  if (!previous || !text.includes('问') || !/退款|取消订单/.test(text)) return false
  if (
    !/(?:^|[，,。；;])\s*(?:我)?(?:先|暂时)?(?:不再问|不问|不用再问|别再问)了?\s*(?=$|[，,。；;！!])/.test(
      text,
    )
  )
    return false
  const service = text.includes('退款') ? '退款' : '取消订单'
  if (!session.intents.some((i) => i.messageId === previous.id && i.feeContext?.service === service))
    return false
  const from = orderReference(previous.text)
  const to = orderReference(text)
  return (
    from.ambiguous ||
    to.ambiguous ||
    !from.ids.length ||
    !to.ids.length ||
    from.ids.some((id) => to.ids.includes(id))
  )
}
