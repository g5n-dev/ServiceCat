import type { FeeContext } from '../routing.ts'
import type { IntentRule } from '../shared.ts'
import { audienceTerms, canonicalFeeText, feeClause, questionScope } from './feeScope.ts'
import { keywordScore, matchesTerm } from '../intentTerms.ts'
import { ruleOperation } from './orderInquiry.ts'
import { consultationKind } from './orderConsultation.ts'

// The same generic keyword ("手续费") may be attached to conflicting
// policies for refunds, cancellations and changes of address. Require
// a matching subject in the title or passage, never just in the tags.
function subjects(text: string, rules: IntentRule[]) {
  const lower = text.toLowerCase()
  const found = new Set<string>()
  if (/退款|退货|\b(?:refund(?:s|ing)?|returns?)\b/.test(lower)) found.add('order.refund')
  if (/取消订单|撤单|退单|\bcancel(?:lation)?\b/.test(lower)) found.add('order.cancel')
  if (/改址|改地址|收货地址|地址改|\baddress\b/.test(lower)) found.add('order.address')
  for (const rule of rules) {
    if (!rule.enabled || !keywordScore(lower, rule.keywords)) continue
    const operation = ruleOperation(rule, rules)
    if (operation) found.add(operation)
  }
  return found
}

// The write connector groups returns and refunds together, but their
// published charges need not coincide. Ambiguous wording proves neither.
function refundService(text: string) {
  const actions = /退货退款|仅退款|退货|退款|\b(?:refunds?|refunding|returns?)\b/g
  let service: FeeContext['service'] | undefined
  for (let match; (match = actions.exec(text));) {
    const word = match[0]
    const label =
      word === '退货退款' || word === '仅退款'
        ? word
        : word === '退货' || word.startsWith('return')
          ? '退货'
          : '退款'
    if (service !== undefined && service !== label) return null
    service = label
  }
  return service ?? '退款'
}

// Only quote a member price when the question and the published
// passage explicitly name the same group. A comparison needs review.
function membership(text: string) {
  if (!/会员|\b(?:members?|s?vip)\b/i.test(text)) return
  // “Not a gold member” does not establish any other membership.
  // Never quote from a passage which excludes the named audience.
  if (
    /(?:非|不是|不属于|没有|未|没|不含|不包括|不适用|除了?)[^，。；,;]{1,10}(?:会员|s?vip)|(?:会员|s?vip).{0,7}(?:除外|过期|失效|到期|不适用|不含|不包括|已退|已取消)|(?:不含|不包括|不适用|除了?|未开通|没开通|已取消|已过期|不是|非|没有)\s*s?vip|(?:不含|不包括|不适用|除了?)会员|\b(?:not|no longer|except|excluding|expired|former|without)\b.{0,25}\b(?:members?|s?vip)\b|\b(?:members?|s?vip)\b.{0,15}\b(?:excluded|excepted|expired)\b/i.test(
      text,
    )
  )
    return null
  let audience: string | undefined
  for (const match of text.matchAll(audienceTerms)) {
    const label = match[0]
    const next = /^(?:非|不|没有|non)/.test(label)
      ? 'non-member'
      : /^(?:会员|members?)$/.test(label)
        ? 'member'
        : label.replace(/会员$/, '')
    if (audience !== undefined && audience !== next) return null
    audience = next
  }
  return audience
}

// A published segment is immutable. Parse its wording once, and discard
// the facts when the index replaces the segment. Never retain customer
// text, rule decisions, availability, rankings or a selected answer.
type Passage = { title: string; passage: string }
function describe(item: Passage) {
  const heading = canonicalFeeText(item.title)
  const body = canonicalFeeText(item.passage)
  const titleGroup = membership(heading)
  const bodyGroup = membership(body)
  const audience =
    titleGroup === null || bodyGroup === null || (titleGroup && bodyGroup && titleGroup !== bodyGroup)
      ? null
      : (titleGroup ?? bodyGroup)
  return {
    heading,
    body,
    audience,
    refund: refundService(heading + ' ' + body),
    source: heading + ' ' + body,
    clause: feeClause(heading, body),
  }
}
const descriptions = new WeakMap<Passage, ReturnType<typeof describe>>()

// An ordinary keyword search for a branch or a product must not pick
// a service charge without checking its business and scope. Shipping and
// product-price FAQs still use ordinary retrieval.
export function serviceFeeText(text: string) {
  return (
    /手续费|服务费|取消费|退款费|改址费|\b(?:refunds?|returns?|cancellation|processing|service) fees?\b/i.test(
      text,
    ) ||
    (/退款|退货|取消订单|撤单|改址|修改地址|\b(?:refunds?|returns?|cancel|address)\b/i.test(text) &&
      /收费|费用|扣费|免费|扣款|\b(?:fees?|costs?|charges?)\b/i.test(text))
  )
}

function serviceLabel(value: string, aliases: string[]) {
  if (!aliases.length) return value
  const word = aliases.find((k) => matchesTerm(value, k))
  return word ? value.replaceAll(word, ' ') : value
}

// Both the follow-up planner and knowledge retrieval need these same
// criteria. Only retrieval should build passage filters and price tracking.
function feeQuestion(text: string, rules: IntentRule[]) {
  if (consultationKind(text) !== 'fee') return
  const question = canonicalFeeText(text)
  const audience = membership(question)
  const scope = subjects(question, rules)
  const [operation] = scope
  // Leave unrelated shipping FAQs on the normal retrieval path.
  if (!operation && /包邮|运费/.test(question) && !/手续费|服务费/.test(question)) return
  // A tenant may name the service differently. Remove its recognized
  // action label only, keeping qualifiers outside the label untouched.
  const aliases: string[] = []
  if (operation) {
    for (const rule of rules) {
      if (!rule.enabled || rule.type === operation || ruleOperation(rule, rules) !== operation) continue
      for (const keyword of rule.keywords) {
        const word = keyword.trim().toLowerCase()
        if (word.length >= 2 && !/会员|门店|分店|地区|手续费|退款|取消订单|地址|\d/.test(word))
          aliases.push(word)
      }
    }
    if (aliases.length > 1) aliases.sort((a, b) => b.length - a.length)
  }
  const requested = questionScope(serviceLabel(question, aliases))
  const service =
    operation === 'order.refund'
      ? refundService(question)
      : operation === 'order.cancel'
        ? ('取消订单' as const)
        : operation === 'order.address'
          ? ('修改收货地址' as const)
          : undefined
  const criteria =
    scope.size === 1 && service && requested !== null && audience !== null
      ? { service, requested, audience }
      : undefined
  return { audience, scope, operation, aliases, requested, service, criteria }
}

export function feeCriteria(text: string, rules: IntentRule[]) {
  return feeQuestion(text, rules)?.criteria
}

export function feeEvidence(text: string, rules: IntentRule[]) {
  const fields = feeQuestion(text, rules)
  if (!fields) return
  const { audience, scope, operation, aliases, requested, service, criteria } = fields
  const recall =
    operation === 'order.refund'
      ? ['退款', '退货', 'refund', 'return']
      : operation === 'order.cancel'
        ? ['取消', '撤单', '退单', 'cancel']
        : operation === 'order.address'
          ? ['地址', '改址', 'address']
          : ['手续费', '服务费', '费用', '收费', 'fee']
  recall.push(...aliases)
  function assess(item: Passage) {
    if (audience === null || scope.size > 1 || requested === null) return
    let description = descriptions.get(item)
    if (!description) {
      description = describe(item)
      descriptions.set(item, description)
    }
    if (description.audience !== audience) return
    if (operation === 'order.refund' && (!service || description.refund !== service)) return
    const { heading, body, source } = description
    // Rule bindings can change without a document revision. Only apply
    // the current aliases after reading immutable wording from the index.
    const clause = aliases.some((k) => source.includes(k))
      ? feeClause(serviceLabel(heading, aliases), serviceLabel(body, aliases))
      : description.clause
    if (!clause || clause.scope !== requested) return
    const actual = subjects(source, rules)
    if (actual.size !== scope.size || (operation && !actual.has(operation))) return
    if (
      !/费|扣款|收钱|差价|金额|扣钱|价格|违约金|\b(?:free|fees?|costs?|charg(?:es?|ed)|price|amount)\b/i.test(
        source,
      )
    )
      return
    return clause.rate
  }
  function record(value: string) {
    if (price && price !== value) conflict = true
    price = value
  }

  // A mixed paragraph may contradict an independent quote. Its individual
  // sentences can veto that quote but can never become customer answers.
  function checkMixed(item: Passage) {
    if (!/[,，;；。]/.test(item.passage.slice(0, -1))) return
    const parts = item.passage.split(/[,，;；。]/).filter((part) => /费|\bfees?\b/i.test(part))
    if (parts.length < 2) return
    for (const passage of parts) {
      const rate = assess({ title: item.title, passage })
      if (rate) record(rate)
    }
  }
  let price: string | undefined
  let conflict = false
  return {
    criteria,
    recall,
    assess,
    matches: (title: string, passage: string) => !!assess({ title, passage }),
    checkMixed,
    record,
    get conflict() {
      return conflict
    },
  }
}
