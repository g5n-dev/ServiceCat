import type { Intent, Session, State } from '../shared.ts'
import { ruleOperation } from './orderInquiry.ts'
import { withoutReceiptOrdinal } from './receiptSelection.ts'
import { orderReference, previousOrder, unboundOtherOrder } from './orderReference.ts'

type Operation = NonNullable<Intent['inquiryFor']>
export const describeInquiry = '请说明要查退款、取消订单还是改址，并提供完整订单号。'
const carrySubject =
  /^(?:那|还有|另外)?\s*(?:(?:订单号?|单号)?\s*[a-z]{0,8}\d{3,24}|另(?:外)?一(?:笔|单)(?:订单)?)\s*(?:呢|怎么样)[？?。!！ ]*$/i
const priorRequest = /刚才|上次|之前|刚刚|那笔|上一笔|\b(?:last|previous|prior|earlier)\b/i
const generic =
  /(?:申请|请求|刚才的?操作)(?:的|现在|目前|还|是否|到|已经|有|那件事|的事){0,4}(?:进度|记录|结果|状态|进展|处理了吗|怎么样了|成功了|通过了)|(?:现在|之前|刚才)?有结果了吗/
const subject = /退款|退货|取消|收货地址|改址|地址改|改地址|撤单|退单|发货|物流|快递|包裹|配送/

// A bare "what about B?" can change the order of a read, never the order
// of an application. Unnamed requests need a single operation in scope.
export function followUpInquiry(
  state: State,
  session: Session | undefined,
  text: string,
  ids: string[],
  recent?: Intent,
): Operation | 'clarify' | undefined {
  if (recent?.inquiryFor && carrySubject.test(text)) return recent.inquiryFor
  if (!generic.test(text) || subject.test(text) || ids.length > 1) return
  const candidates = new Set<Operation>()
  if (session)
    for (const owner of session.intents) {
      if (
        !owner.entities.orderId ||
        (ids.length && ids[0] !== owner.entities.orderId) ||
        owner.contextClosed ||
        owner.topicClosed ||
        owner.inquiryFor ||
        ['blocked', 'missing', 'provisional', 'unknown'].includes(owner.status)
      )
        continue
      const rule = state.rules.find((r) => r.id === owner.ruleId)
      const operation = rule && ruleOperation(rule, state.rules)
      if (operation) candidates.add(operation)
    }
  return candidates.size === 1 ? [...candidates][0] : 'clarify'
}

// Resolve the actual order before compiling DSL conditions and presenting
// the approval. The scheduler must never change the approved order later.
export function selectInquiryOrder(
  state: State,
  session: Session | undefined,
  intent: Intent,
  source: string,
) {
  if (!priorRequest.test(source) || (unboundOtherOrder(source, []) && !previousOrder.test(source))) return
  const owner = session?.intents.findLast((item) => {
    if (
      item.inquiryFor ||
      !item.entities.orderId ||
      item.contextClosed ||
      item.topicClosed ||
      ['missing', 'blocked', 'provisional', 'unknown'].includes(item.status)
    )
      return false
    const rule = state.rules.find((r) => r.id === item.ruleId)
    return item.type === intent.inquiryFor || (rule && ruleOperation(rule, state.rules) === intent.inquiryFor)
  })
  if (owner) intent.entities.orderId = owner.entities.orderId
  else delete intent.entities.orderId
}

const split = /[,，。;；!?！？]|(?:另外|同时|顺便|以及|还有(?!多久|几天|多少))|和|\s+and\s+/i
const read = /查|看|订单状态|物流|包裹|快递|配送|发货|\b(?:shipping|track|delivery|package|order status)\b/i
const skip = /(?:先)?(?:不要|不用|别|不必)(?:再|帮我)?(?:查|看)/
// A single clarification can stand for several orders even when the
// planner could not safely split the original question.
export function receiptBoundary(text: string, intentCount: number) {
  return intentCount > 1 || orderReference(text).ids.length > 1
}

export const deferredOperation = /(?:先|暂时)?(?:放一放|放下|搁置|不提了|不谈了|放一边|放到一边)/

// Independent read clauses may share one number. With several numbers
// every clause must own its ID, and no source number may be discarded.
export function splitInquiryReads(text: string, ids: string[], classify: (source: string) => Intent[]) {
  if (!ids.length || ids.length > 8 || unboundOtherOrder(withoutReceiptOrdinal(text), ids)) return
  const parts = text
    .split(split)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length < 2 || parts.length > 12) return
  // In "查 A 和 B 的退款进度", the question applies to both IDs.
  // Limit propagation to a list of bare IDs with one explicit read
  // predicate. Each expanded clause must still pass its own read DSL.
  const suffix =
    ids.length > 1 &&
    parts.length === ids.length &&
    /(?:和|以及|、)/.test(text) &&
    parts.at(-1)!.match(/(的\s*(?:退款|改址|取消订单|撤单)(?:申请)?(?:进度|结果|状态))$/)?.[1]
  if (suffix) {
    const bare = parts.map((part, n) =>
      n === parts.length - 1
        ? part.slice(0, -suffix.length).trim()
        : part.replace(/^(?:请)?(?:查询|查看|查)\s*/, ''),
    )
    if (bare.every((part) => orderReference(part).slotOnly)) {
      const shared = parts.map((part, n) => {
        const input = n === parts.length - 1 ? part : part + suffix
        const [intent, extra] = classify(input)
        if (
          !extra &&
          intent?.inquiryFor &&
          intent.status === 'recognized' &&
          intent.entities.orderId === ids[n]
        )
          return { intent, input }
      })
      if (
        shared.every((r) => r !== undefined) &&
        shared.every((r) => r.intent.inquiryFor === shared[0].intent.inquiryFor)
      )
        return shared
      return
    }
  }
  const clauses: string[] = []
  for (let n = 0; n < parts.length; n++) {
    const part = parts[n]
    if (skip.test(part)) continue
    if (/^(?:订单号?|单号)?\s*[a-z]{0,8}\d{3,24}$/i.test(part) && orderReference(part).slotOnly) {
      if (ids.length === 1) continue
      if (!parts[n + 1] || orderReference(parts[n + 1]).ids.length) return
      clauses.push(part + '，' + parts[++n])
    } else clauses.push(part)
  }
  if (clauses.length < 2 || clauses.length > 8) return
  const results: { intent: Intent; input: string }[] = []
  for (const input of clauses) {
    const matches = classify(input)
    const [intent] = matches
    if (
      matches.length !== 1 ||
      !['order.query', 'logistics.query'].includes(intent.type) ||
      (!intent.inquiryFor && !read.test(input)) ||
      intent.status !== 'recognized' ||
      (!intent.entities.orderId && ids.length !== 1)
    )
      return
    intent.entities.orderId ??= ids[0]
    if (!ids.includes(intent.entities.orderId)) return
    results.push({ intent, input })
  }
  if (
    results.some(({ intent }) => intent.inquiryFor) &&
    new Set(results.map(({ intent }) => intent.entities.orderId)).size === ids.length
  )
    return results
}
