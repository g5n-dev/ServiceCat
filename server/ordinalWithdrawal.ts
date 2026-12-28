import { indexSession, requestLinks } from '../requestHistory.ts'
import type { Intent, IntentRule, Session, Task } from '../shared.ts'
import { orderAttempts } from '../receiptHistory.ts'
import { aliasConflict, namedAttempts, receiptOrdinal } from './receiptSelection.ts'
import { asksForOutcome, ruleOperation } from './orderInquiry.ts'
import { normalizeOrderText, orderReference } from './orderReference.ts'
import { repeatedOperation } from './submissionScope.ts'
import { keywordScore } from '../intentTerms.ts'

// Numbered requests identify a historical application, not a new order
// change. Parse the command separately from the original ID and DSL text.
const cue =
  /撤[回销掉]|收回|保留|取消.{0,26}(?:申请|退款|改址)|不要办|别再办|\b(?:withdraw|retract|revoke|keep|cancel)\b/i
const command =
  /^(?:请|麻烦|帮我|给我|我想|我要|请你|我|的){0,5}(?:撤回|撤销|撤掉|收回|取消)(?:我|的|那|一笔|订单号|单号|订单|第[零〇一二两三四五六七八九十百千\d]+[笔次个份项]|最早|最初|首笔|首次|最新|最后|笔|退款|退货|改址|修改地址|取消订单|撤单|申请|请求|操作|谢谢){1,14}$/
const english =
  /^(?:please )?(?:withdraw|retract|revoke|cancel) (?:the |my )?(?:first|second|third|fourth|fifth|last|latest|earliest|\d+(?:st|nd|rd|th)) (?:refund |address change |cancell?ation )?(?:application|request|refund|cancell?ation|address change|one)(?: for(?: order)?)?$/i

export function ordinalWithdrawal(text: string) {
  if (!cue.test(text)) return
  const position = receiptOrdinal(text)
  if (position === undefined || asksForOutcome(text)) return
  // The ordinary order cancellation command is not a request to revoke
  // an application. Only accept an explicit application or refund here.
  if (
    /^\s*(?:please )?cancel\b/i.test(text) &&
    !/\b(?:refund|application|request|change|cancell?ation)\b/i.test(text)
  )
    return
  return position
}

const clarify = '请一起说明要撤回的完整订单号、业务和申请顺序。本次未撤回或新建申请。'
const unchanged = '该序号没有匹配到可撤回的申请。请核对订单号、业务和申请顺序，本次未变更。'

export function selectWithdrawal(
  session: Session,
  text: string,
  rules: IntentRule[],
  statusOf: (session: Session, intent: Intent, operation: string) => string | undefined,
  pending: (session: Session, id: string) => string[] | undefined,
  options?: {
    receiptJobs?: (session: Session) => readonly Task[]
    position?: ReturnType<typeof ordinalWithdrawal>
  },
) {
  const position = options && 'position' in options ? options.position : ordinalWithdrawal(text)
  if (position === undefined) return
  if (position === 'ambiguous' || text.length > 200) return clarify
  const { ids, ambiguous } = orderReference(text)
  if (ambiguous || ids.length > 1) return clarify
  const [id] = ids
  const normalized = normalizeOrderText(text).toLowerCase()
  const words = (id ? normalized.replace(id.toLowerCase(), '') : normalized)
    .replace(/[。.,，!]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  const named = repeatedOperation(words)
  const alias = rules.filter(
    (rule) =>
      rule.type !== ruleOperation(rule, rules) &&
      keywordScore(normalized, rule.keywords) &&
      ruleOperation(rule, rules) &&
      (!named || ruleOperation(rule, rules) === named),
  )
  if (alias.length > 1 || aliasConflict(session, text, alias[0], id)) return clarify
  // A tenant can rename an application. Accept its exact keyword only
  // in the business slot. Keep the original text for the journal.
  let phrase = words
  if (alias.length) {
    const word = alias[0].keywords
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k && phrase.includes(k))
      .sort((a, b) => b.length - a.length)[0]
    if (!word || /不|别|撤回|撤销|保留|[?？]/.test(word)) return clarify
    phrase = phrase.replace(word, '申请')
  }
  const compact = phrase
    .replace(/ /g, '')
    .replace(/^(?:请|麻烦|帮我|我想)?(?:把|将)?([^撤]+)(?:撤回|撤销)(?:一下|掉)?(?:吧|啊|了)?$/, '撤回$1')
  if (!command.test(compact) && !english.test(phrase)) return clarify
  const operations = compact.match(/退款|退货|改址|修改地址|取消订单|撤单/g)
  if (operations && operations.length > 1) return clarify
  const operation = named ?? (alias.length ? ruleOperation(alias[0], rules) : undefined)
  let rows: { owner: Intent; operation: string }[]
  if (options?.receiptJobs) {
    const attempts = orderAttempts(session, options.receiptJobs(session), { orderId: id, operation })
    if (!attempts) return clarify
    rows = attempts
  } else {
    // Planning-only replay has no execution journal. Its projection of
    // accepted and withdrawn steps is the sole authority in that context.
    rows = []
    const index = indexSession(session)
    for (const owner of session.intents) {
      if (!owner.entities.orderId || owner.inquiryFor || (id && owner.entities.orderId !== id)) continue
      for (const op of operation ? [operation] : ['order.refund', 'order.cancel', 'order.address']) {
        if (!statusOf(session, owner, op)) continue
        if (!requestLinks(session, owner, index)) return clarify
        rows.push({ owner, operation: op })
      }
    }
  }
  if (alias.length) {
    const own = namedAttempts(session, rows, alias[0])
    if (!own) return clarify
    rows = own
  }
  if (
    new Set(rows.map((r) => r.owner.entities.orderId)).size > 1 ||
    new Set(rows.map((r) => r.operation)).size > 1
  )
    return clarify
  const selected = position === 'last' ? rows.at(-1) : rows[position - 1]
  if (
    !selected ||
    selected.owner.topicClosed ||
    !pending(session, selected.owner.id)?.includes(selected.operation)
  )
    return unchanged
  return selected.owner
}
