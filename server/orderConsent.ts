import { asksWhoAuthorized, decisionCue, feeDispute } from './feeDispute.ts'
import { denial, refusalFragment, renewedRequest } from './consentWords.ts'
import { keywordScore } from '../intentTerms.ts'
import type { Intent, IntentRule } from '../shared.ts'
import { canonicalFeeText } from './feeScope.ts'
import { isPolicyQuestion } from './knowledgeQuery.ts'
import { acceptedFeeRequest, consultationKind } from './orderConsultation.ts'
import { asksForOutcome, ruleOperation } from './orderInquiry.ts'
import { explicitQuery, orderReference } from './orderReference.ts'
import {
  aliasRefundWithdrawal,
  aliasRefundDecision,
  refundWithdrawalClause,
  refundApplicationDecision,
} from './submissionScope.ts'

// Reusable only as a text prefilter. Action names, including tenant aliases,
// are resolved against the live rules before selecting a pending request.
const consentCue =
  /[问咨授没说同知想了打仅叫让并允价提决未不拒否考]|\b(?:asking|ask|about|authori[sz](?:e[ds]?|ation)|approv(?:e[ds]?|al)|agre(?:e[ds]?|ement)|request(?:ed)?|consent(?:ed)?|permission|accept(?:ed)?|decline[ds]?|refus(?:e[ds]?|al))\b/i
export function feeClarificationCue(text: string) {
  return consentCue.test(text) || decisionCue.test(text) || /[指换店]|地区|会员|vip|\bmean\b/i.test(text)
}

const asking =
  /(?:只(?:是)?|仅仅?是?|就)(?:想|是|在|先|随便|想要){0,3}(?:问|了解|知道|询价|咨询|询问|打听)|(?:^|[,。;!?、])\s*(?:我)?(?:只是?|仅仅?)?(?:在|是|想|要|是在|是想)?(?:询问|询价|咨询|打听|想知道|想了解|问的是|问一下|问问|问下|问个价|在问)|^(?:我?(?:想|只想|是想)?问|请问|请咨询|能否咨询|我刚才只说)|(?:只是|仅仅?)咨询|\b(?:just|only) (?:asking|checking|enquiring|inquiring)\b|\b(?:i(?: am|['’]m)?\s+(?:asking about|want to ask about)|what about)\b/
const fresh =
  /^(?:我)?(?:刚才|之前|已经|刚刚)?(?:只是?|仅仅?)?(?:咨询|问问?|了解)(?:过了?|好了?|清楚了?|完了?)?[,。;!]\s*(?:我)?(?:现在|接下来)?(?:请|麻烦|我确认|确认|帮我|申请|提交|办理)(?:直接|帮我|申请|办理|提交)*(?:退款|取消订单|退货|改址|修改收货地址)\s*(?:订单号?)?\s*sc\d{8}[。!.]?$/
// Only normalize ASR spaces inside Chinese words for a complete, fresh
// imperative after a finished consultation. Never join order digits.
export function completedQuestion(raw: string) {
  const renewed = renewedRequest(raw)
  if (renewed) return renewed
  if (!/[问咨]/.test(raw) || !/[^\S\r\n]/.test(raw)) return
  const value = canonicalFeeText(raw)
  if (fresh.test(value)) return value.replace(/sc(\d{8})/, 'SC$1')
}

const label =
  /退款|退货|退\s*sc\d{8}\s*的款|取消订单|撤单|退单|修改(?:收货)?地址|改址|改地址|返款|\b(?:refunds?|returns?|cancel|address)\b/
export const clauseBoundary = /[,，。;；!?！？、]|(?:另外|同时|顺便|以及|还有)/

// This predicate is shared with the read-only compiler. Word order is
// immaterial ("查物流 A" and "查 A 的物流" both belong to the read).
export function consentRead(clause: string) {
  return explicitQuery.test(clause) && !denial.test(canonicalFeeText(clause)) && !consultationKind(clause)
}

function operationNames(text: string, rules: IntentRule[]) {
  const names = new Set<NonNullable<Intent['inquiryFor']>>()
  if (/退款|退货|退\s*sc\d{8}\s*的款|\b(?:refunds?|returns?)\b/.test(text)) names.add('order.refund')
  if (/取消订单|撤单|退单|\bcancel\b/.test(text)) names.add('order.cancel')
  if (/改址|改地址|修改(?:收货)?地址|\baddress\b/.test(text)) names.add('order.address')
  for (const rule of rules) {
    if (!rule.enabled || !keywordScore(text, rule.keywords)) continue
    const op = ruleOperation(rule, rules)
    if (op) names.add(op)
  }
  return names
}

// A decision by a merchant, or a question about approval, is not a
// customer withdrawing consent. Keep the read bound to its own subject.
function decisionReport(text: string, rules: IntentRule[]) {
  const decision = text.split(clauseBoundary).find((c) => denial.test(c))
  if (!decision || /(?:我|本人)(?:可|还|又|从来|根本|并)?(?:没|未|不|拒绝|否认)/.test(decision)) return
  if (
    !/(?:被|商家|商户|卖家|店家|客服|平台|你们?|对方|系统|审核员|主管|公司|他|她)(?:那边)?(?:是否|还|一直|已经|为啥|为什么)?(?:没|未|不|拒|否)|(?:为什么|为何|怎么|为啥|是否|是不是|还没).{0,10}(?:批|同意|确认|接受|拒绝)|(?:同意|批准|接受|确认|拒绝)(?:了|过)?[吗么没]|是否到账|\b(?:merchant|seller|you|they|he|she|why|was|has|is)\b/.test(
      decision,
    )
  )
    return
  const { ids, ambiguous } = orderReference(text)
  const ops = operationNames(text, rules)
  if (ambiguous || ids.length !== 1 || ops.size !== 1) return
  return { operation: [...ops][0], orderId: ids[0] }
}

// Ambiguous statements can block a new write but are not sufficient
// evidence to cancel an existing one.
const unclear =
  /(?:撤回|撤销|取消申请|并非|不是说不)|(?:没(?:有)?|未|不|别|不要)(?:再|要|是|说)?(?:拒绝|没|不|未|否认)|(?:没(?:有)?|不)(?:确定|想好|决定好)|(?:手[续續]|服务|扣|运|收)费|费用|扣钱|扣款|价格|金额|方案|建议|转人工|会员|(?:你们?|商家|卖家|平台|客服|系统|对方|被)(?:还|已经|一直)?(?:不|未|没|拒绝)|(?:为什么|为何|是否|怎么办|[吗么]$)|\b(?:not|never|no) (?:not|refuse|decline)|\b(?:price|fee|charge|shipping|seller|merchant)\b/

const quoteOnly = /(?:询价|咨询|只问).{0,10}不办理/

// A refusal can withdraw one named, numbered application. Never infer
// either field from a separate read or the previous conversational focus.
export function deniedOrder(text: string, rules: IntentRule[]) {
  // A detached "I did not say" may negate the withdrawal, not the
  // application. Do not attach that fragment to a retained application.
  if (refundApplicationDecision(text) === 'keep' || aliasRefundDecision(text, rules) === 'keep') return
  const normalized = canonicalFeeText(text)
  const clauses = normalized.split(clauseBoundary).filter(Boolean)
  const refusedService = quoteOnly.test(normalized)
  const denied = clauses.filter((c) => denial.test(c) || (refusedService && c.includes('不办理')))
  // Prefer a self-contained denial. Only a detached predicate ("退款 A，
  // 我没答应") can take its subject from the adjacent declarative clause.
  // Never borrow a number from a status, price or tracking question.
  if (denied.length > 1 || !denied.length) return
  let subject = denied[0]
  if (explicitQuery.test(subject) || unclear.test(subject.trim())) return
  if (!operationNames(subject, rules).size) {
    if (!refusalFragment(subject)) return
    const subjects = clauses.filter(
      (c) =>
        c !== subject &&
        !explicitQuery.test(c) &&
        !consultationKind(c) &&
        !isPolicyQuestion(c) &&
        !asksForOutcome(c) &&
        operationNames(c, rules).size,
    )
    if (subjects.length !== 1 || Math.abs(clauses.indexOf(subject) - clauses.indexOf(subjects[0])) !== 1)
      return
    subject += ',' + subjects[0]
  }
  const ops = operationNames(subject, rules)
  const { ids, ambiguous } = orderReference(subject)
  if (ambiguous || ids.length > 1 || ops.size !== 1) return
  if (!ids.length && orderReference(text).ids.length) return
  return { orderId: ids.at(0), operation: [...ops][0] }
}

type Decision = { operation: NonNullable<Intent['inquiryFor']>; orderId: string }
type OrderLimit = {
  negative: boolean
  report?: Decision
  target?: Decision
  feeFor?: Decision
  unnumbered?: Decision['operation']
  focusedHold?: boolean
  combined?: boolean
  read: boolean
  message: string
}

export function orderLimit(raw: string, rules: IntentRule[]): OrderLimit | undefined {
  // Store names and member labels can change a quote but do not by
  // themselves require the cost of classifying an order authorization.
  if (!consentCue.test(raw) && !decisionCue.test(raw)) return
  // A price complaint can explain why the customer is withdrawing a
  // refund application. It does not replace the explicit instruction.
  if (refundWithdrawalClause(raw) || aliasRefundWithdrawal(raw, rules)) return
  const text = canonicalFeeText(raw)
  if (renewedRequest(raw) || acceptedFeeRequest(raw, rules)) return
  if (/^不是(?:我)?要[^,]+,\s*(?:而)?是要/.test(text)) return
  if (asksWhoAuthorized(text) && (label.test(text) || operationNames(text, rules).size))
    return {
      negative: false,
      read: text.split(clauseBoundary).some(consentRead),
      message: '仅凭订单状态无法确认由谁授权。本次未提交或撤回申请，请联系人工核实授权记录。',
    }
  const dispute = feeDispute(text, clauseBoundary, (part) => operationNames(part, rules))
  if (dispute)
    return { ...dispute, negative: denial.test(text), read: text.split(clauseBoundary).some(consentRead) }
  const negative =
    denial.test(text) ||
    /(?:不是不|并非不|不是说不|(?:不想|不要|不必|不用|别)(?:再)?撤[回销]|(?:还在|正在)考虑)/.test(text) ||
    /(?:先问我|等我(?:同意|批准|授权|点头|答应|确定|想好))/.test(text) ||
    quoteOnly.test(text)
  if (
    !negative &&
    !asking.test(text) &&
    !/^(?:我)?不是.{1,16}(?:店|地区)(?:的)?(?:退款|退货|取消订单|改址)/.test(text)
  )
    return
  if (!label.test(text) && !operationNames(text, rules).size && !refusalFragment(text)) return
  if (!negative && (fresh.test(text) || /转人工|撤回|停止|不要|不用|不办|先别|取消申请/.test(text))) return
  // Established, read-only policies and results must still get an answer.
  if (!negative && (consultationKind(raw) || isPolicyQuestion(raw) || asksForOutcome(text))) return
  return {
    negative,
    report: negative ? decisionReport(text, rules) : undefined,
    read: text.split(clauseBoundary).some(consentRead),
    message: negative
      ? '本次未提交新的订单变更。请说明需要核实的业务和完整订单号。'
      : '本次仅作咨询。请说明要了解的项目和适用条件。如需办理，请明确提出操作并提供完整订单号。',
  }
}
