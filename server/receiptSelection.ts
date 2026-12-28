import { orderReference } from './orderReference.ts'
import type { Intent, IntentRule, Session } from '../shared.ts'
import { indexSession, requestLinks } from '../requestHistory.ts'
import { keywordScore } from '../intentTerms.ts'

// Inspect labels before narrowing to one operation. A keyword reassigned
// from refunds to cancellations must not select the new cancellation.
export function aliasConflict(
  session: Session,
  text: string,
  alias: IntentRule | undefined,
  orderId?: string,
  before?: Intent,
) {
  const lower = text.toLowerCase()
  const keywords = alias?.keywords.filter((word) => keywordScore(lower, [word]))
  let index: ReturnType<typeof indexSession> | undefined
  for (const owner of session.intents) {
    if (owner === before) break
    if (owner.inquiryFor || !owner.entities.orderId || (orderId && owner.entities.orderId !== orderId))
      continue
    const ref = owner.orderAttempt
    if (ref) {
      if (!ref.aliasTerms || !keywordScore(lower, ref.aliasTerms)) continue
      if (
        ref.ruleId !== alias?.id ||
        owner.type !== alias.type ||
        (alias.capabilityId !== ref.capabilityId && alias.capabilityId !== ref.operation)
      )
        return true
    } else if (
      keywords?.length &&
      !owner.orderAttemptAbsent &&
      owner.ruleId &&
      owner.ruleId !== alias?.id &&
      !/^(?:order|logistics|knowledge|human)\./.test(owner.type)
    ) {
      index ??= indexSession(session)
      if (
        requestLinks(session, owner, index)?.some(({ message }) =>
          keywordScore(message.text.toLowerCase(), keywords),
        )
      )
        return true
    }
  }
  return false
}

// An old label can be reassigned to another rule. Its original attempts
// must not silently become the new rule's first/last application. This
// check uses source utterances, including a request completed by a slot.
export function namedAttempts<T extends { owner: Intent; operation: string }>(
  session: Session,
  rows: T[],
  alias: IntentRule,
) {
  const index = indexSession(session)
  const own: T[] = []
  for (const row of rows) {
    if (row.owner.ruleId === alias.id) {
      if (row.owner.type !== alias.type) return
      own.push(row)
    } else if (row.owner.type !== row.operation) {
      const links = requestLinks(session, row.owner, index)
      if (!links || links.some(({ message }) => keywordScore(message.text.toLowerCase(), alias.keywords)))
        return
    }
  }
  return own
}

export function correctedNumber(text: string) {
  const answer = text.replace(
    /^(?:不对|不是|我说的是|我指的是|我的意思是|应该是|我是说)[，,。\s]*(?:是)?\s*/,
    '',
  )
  return text !== answer && orderReference(answer).slotOnly
}

// Positions refer to actual application attempts in a single order's
// history. Never use an out-of-range position as shorthand for "latest".
const position =
  /第\s*([零〇一二两三四五六七八九十百千\d]+)\s*(?:笔|次|个|份|项)|(?:最早|最初|首笔|首次|头一笔)|(?:最新|最后一?[笔个次份项]?)|\b(first|second|third|fourth|fifth|last|latest|earliest|\d+(?:st|nd|rd|th))\s+(?:(?:submitted|requested|pending|order|address)\s+){0,3}(?:request|application|refund|change|cancell?ation|one)\b/gi

// A "first refund" can be scoped to an ID before the action. A "first
// order" still needs an explicit ID in its clause. Use only on read paths.
export function withoutReceiptOrdinal(text: string) {
  return text.replace(
    /第\s*[零〇一二两三四五六七八九十百千\d]+\s*(?:笔|次|个|份|项)(?=\s*(?:的)?(?:退款|返款|退货|取消|撤单|改址|改地址|收货地址|修改|申请|请求|办理|提交|操作|进度|审核|审批))/g,
    '',
  )
}

export function receiptOrdinal(text: string): number | 'last' | 'ambiguous' | undefined {
  const input = text.normalize('NFKC').toLowerCase()
  const matches = input.matchAll(position)
  const match = matches.next().value
  if (!match) return
  if (matches.next().value) return 'ambiguous'
  const [, cn, en] = match
  if (en) {
    if (en === 'last' || en === 'latest') return 'last'
    if (en === 'earliest') return 1
    const number = ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(en) + 1 || parseInt(en, 10)
    return Number.isSafeInteger(number) && number > 0 ? number : 'ambiguous'
  }
  if (!cn) return /^最[新后]/.test(match[0]) ? 'last' : 1
  const number =
    Number(cn) || (cn.length === 1 ? '零一二三四五六七八九十'.indexOf(cn.replace('两', '二')) : 0)
  return Number.isSafeInteger(number) && number > 0 ? number : 'ambiguous'
}
