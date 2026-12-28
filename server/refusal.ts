import { refusalFragment, renewedRequest } from './consentWords.ts'
import { consultationKind } from './orderConsultation.ts'
import { ruleOperation } from './orderInquiry.ts'
import {
  aliasRefundDecision,
  applicationWithdrawal,
  asksAboutWithdrawal,
  preventResubmission,
  refundApplicationDecision,
  refundWithdrawalClause,
  processingControl,
  withdrawOriginal,
} from './submissionScope.ts'
import type { Intent, IntentRule, Session } from '../shared.ts'
import { classifySpeech, defaultInterruption, type Interruption } from '../speech.ts'
import { withdrawalQuestion } from './knowledgeQuery.ts'
import { englishDenial, englishNegativeCommand, keywordScore, matchesTerm } from '../intentTerms.ts'
import {
  declinesSlot,
  hasUnclearOrderDigits,
  incompletePrefix,
  normalizeOrderText,
  orderNumbers,
  orderReference,
  previousOrder,
  unboundOtherOrder,
} from './orderReference.ts'

// A standalone negative may decline an unanswered slot. It is never enough
// to identify an existing approval or to authorize a new write.
const negative =
  /^(?:(?:我|先|请|暂时|还是|请你|真的)){0,3}(?:不要|不用|不需要|不想要?|无需|不|别|请勿|不必|不要再)$/
const englishMarker = new RegExp(
  String.raw`^(?:no\s+)?(?:please\s+)?(?:i\s+)?` +
    englishNegativeCommand.source +
    String.raw`(?:\s+(?:want|need)(?:\s+to)?)?(?:\s+(?:please|thanks?|thank\s+you))?$`,
  'i',
)
const marker = (text: string) =>
  refusalFragment(text) ||
  (englishNegativeCommand.test(text) &&
    englishMarker.test(text.replace(/[，。！？、；：,.!?;:…]+/g, ' ').trim())) ||
  (/[不无别勿]/.test(text) &&
    negative.test(text.trim().replace(/[，。！？、；：,.!?;:…]|(?<=[\u4e00-\u9fff])\s+/gu, '')))

export { marker as negativeFragment }

// "Cancel my refund" withdraws a refund. It never cancels the order.
// Scope the imperative to its object so "cancel order ...", questions
// about a cancellation, and a separate positive clause stay independent.
export const englishWithdrawal =
  /\b(?:cancel|withdraw|retract|revoke|stop|ignore|forget|disregard|never\s*mind)\b/i
const focusedEnglish =
  /^(?:(?:i(?:'ve| have)? changed my mind|please|kindly|could you|can you|i(?:'d| would) like to|i want to)[,.!，。 ]+){0,3}(?:never\s*mind|(?:cancel|withdraw|retract|revoke|stop|ignore|forget|disregard)\s+(?:(?:my|this|that|the|last|earlier|previous|prior)\s+){0,3}(?:it|one|request|application)(?: i (?:just )?made)?|(?:please )?(?:do not|don['’]?t)\s+(?:go through|proceed|process|continue)(?: with)?(?: (?:it|this|that|my|the|request)){0,3})(?:[, ]+(?:thanks|please))?[。！!.?？ ]*$/i

// A reference to the previous *request* must never become a new
// cancellation of the underlying order, even in a standalone preview.
// Every English alternative contains a complete word. Each Chinese
// form contains 撤, 取, 刚 or 废, including “上次的申请作废”. Do not
// trim or remove whitespace from unrelated inputs on every turn.
const retractCue = /[撤取刚废]|\b[a-z]{2,}\b/i

export function retractFocused(text: string) {
  if (!retractCue.test(text)) return false
  const trimmed = text.trim()
  if (focusedEnglish.test(trimmed) || /^(?:请)?(?:撤回|撤销)上一步操作[。！!.]*$/.test(trimmed)) return true
  const compact = text.replace(/\s/g, '')
  return (
    /^(?:请|麻烦)?(?:把|将)?(?:刚才|刚刚|上次|这次)的?(?:申请|请求|操作|审批)作废(?:吧|了)?[。！!.]*$/.test(
      compact,
    ) ||
    /^(?:请|帮我|麻烦你?|先)?(?:(?:撤回|撤销)(?:刚才|刚刚|这|那|上次|前面|上一)(?:的|那|这)?(?:一?[个笔单])?(?:的)?(?:申请|请求|操作|订单|审批)?|取消(?:刚才|刚刚|这|那|上一)(?:的|那|这)?(?:一?[个笔单])?(?:的)?(?:申请|请求|操作|审批)|(?:刚才|刚刚)(?:那|这)?一?[个笔单](?:不用|不要|算)了)[。！!.]*$/.test(
      compact,
    )
  )
}

// A customer declining a second submission need not repeat the action.
// These forms can close a missing slot but do not name a different order.
export function declinesSubmission(text: string) {
  return /^(?:算了[，,。 ]*)?(?:先|请|暂时)?(?:不要|不用|不需要|别)(?:(?:再|重复|重新|再次)(?:提交|申请|办理|操作|执行)(?:一次)?了?|了[，,。 ]*(?:我)?(?:是|只是)?想(?:问|查)(?:之前|上次)?(?:的)?进度)[。！!. ]*$|^(?:不是我要|不是我想)(?:申请)?退款[，,。 ]*(?:我)?(?:帮别人)?问问[。！!. ]*$|^(?:please )?(?:do not|don['’]?t) (?:submit|send|request|process|apply for) (?:another|a new|that|it)(?: one| again| request)?[.! ]*$/i.test(
    text.trim(),
  )
}

export function declinesOrderReply(text: string) {
  // Include legacy requests that were filled after a spoken refusal.
  if (processingControl(text)) return true
  // Every English refusal has at least one complete word. A bare SC
  // identifier has none. Whitespace in Chinese never removes these cues.
  if (!/[不无别勿算撤取废没未拒否]|\b[a-z]{2,}\b/i.test(text)) return false
  if (marker(text) || retractFocused(text) || declinesSubmission(text)) return true
  if (previousOrder.test(text) && /撤回|撤销|不用|不要|不退了|先别/.test(text)) return true
  if (!/[不无别勿算]/.test(text)) return false
  if (declinesSlot(text)) return true
  const prefix =
    /^(?:(?:我|先|请|还是|暂时)){0,3}(?:不要|不用|不需要|不想要?|无需|别|不必)(?:了)?[，。！？、；：,.!?;:…\s]*/.exec(
      text.trim(),
    )
  return !!prefix && orderReference(text.trim().slice(prefix[0].length)).slotOnly
}

// Distinct voice finals are separate journal entries. When the boundary
// can change the meaning, ask again instead of concatenating the entries,
// borrowing a previous order, or cancelling an unrelated approval.
export function fragmentQuestion(
  channel: Session['channel'],
  previous: string | undefined,
  text: string,
  rules?: IntentRule[],
) {
  if (!previous || (channel !== 'phone' && channel !== 'voice' && channel !== 'avatar')) return
  if (marker(previous)) {
    if (/^我?现在确认(?:申请|提交|办理)?(?:退款|取消订单|退货)\s*SC\d{8}[。！!.]?$/i.test(text.trim())) return
    if (/^(?:确认|确定|现在要|重新|我确认|改为|改查|我现在要|actually\b|i\s+(?:meant|confirm)\b)/i.test(text))
      return
    const lower = text.toLowerCase()
    if (
      /取消|退款|退货|退单|地址|cancel|refund|address/i.test(text) ||
      orderReference(text).slotOnly ||
      rules?.some((rule) => isOrderAlias(rule, rules) && keywordScore(lower, rule.keywords))
    )
      return '上一段听到了否定词。请把要办理或撤回的操作和完整订单号一起说。本次未发起新操作。'
  }
  if (
    /[sＳｓ]/i.test(previous) &&
    /^(?:(?:订单(?:编号|号)?|单号|#)\s*(?:是|为|:)?\s*)?(?:c\s*)?\d[\d\s]*[。.!！]?$/i.test(
      text.normalize('NFKC').trim(),
    ) &&
    incompletePrefix.test(normalizeOrderText(previous))
  )
    return '订单号可能被分成了两段，请在同一句中提供包含前缀的完整订单号。本次未发起新操作。'
}

// Only bind a withdrawal to an order when the object actually names
// an order. A refusal about a subscription must not touch the order queue.
const orderObject =
  /^(?:(?:我的)?(?:这|那)?(?:笔|个)?(?:订单(?:编号|号)?|单号|单))?(?:[为是#:：]?[a-z0-9_-]{0,36}\d[a-z0-9_-]{0,36}(?:这(?:笔|个)?(?:订单|单))?)?(?:了|啦|吧|啊|谢谢|就好)*$/i
const negativeWord =
  /(?:(?<!是)不是(?:要|想|让你)?|不再|不要|不用|无需|不必|(?<![区分特别识])别|不想要?|不需要|不打算|请勿|禁止|没(?:有)?(?:要求|说要|申请|让你?|请你?|叫你?|同意|授权|要)|撤销|撤回|不)/
const modifier =
  /(?:请你?|麻烦你?|再|重新|重复|再次|直接|自动|擅自|马上|立刻|现在|立即|急着|随便|先|替我|帮忙|帮我|给我|继续|去|执行|申请|办理?|做|进行|提交|发起)/
const modifiers = new RegExp(modifier.source + '{0,8}')
// A spoken order object can precede the verb without 把 or 将. Keep
// it inside the denial, including when the verb is a tenant alias.
const deniedOrderObject =
  /(?:(?:把|将|对|给)(?:这笔|这个|我的)?(?:订单(?:号)?|单号)?[#：:]?[a-z0-9_-]{0,37}|(?:(?:这笔|这个|我的)?(?:订单(?:编号|号)?|单号)[#：:]?|(?=sc\d))[a-z0-9_-]{0,36}\d[a-z0-9_-]{0,36})(?:进行|给|的)?/
const denialBefore = new RegExp(
  negativeWord.source +
    modifiers.source +
    '(?:' +
    deniedOrderObject.source +
    ')?' +
    /(取消|退款|退货|退单|(?:修改|更改|变更|换|改)(?:收货)?地址|(?:收货)?地址(?:修改|更改|变更|换|改)|查询|修改|下单|查|改|发货|转接|处理|换货)/
      .source,
  'i',
)
const denialAfter =
  /(取消|退货|退款|退单|下单|改地址)((?:这笔|这个|我的|昨天的?)?(?:订单(?:号)?|单号)?[#：:]?[a-z0-9_-]{0,37})(?:还是|暂时|先)?(?:不用|不要|算了|不需要|不办|不用办|别办|别办理|不要办|别处理|不要处理|先等等)(?:了|啦|吧|啊|谢谢)*$/i

// 'Do not cancel my refund' leaves the pending operation alone.
export const keepPending =
  /\b(?:do not|don['’]?t|not|never)\s+(?:cancel|withdraw|retract|stop|revoke)\s+(?:(?:my|the|this|that|pending|earlier|previous|order)\s+){0,4}(?:request|refund|cancellation)\b/i

function deniedAction(raw: string) {
  if (keepPending.test(raw)) return 'other'
  const refund = refundApplicationDecision(raw)
  if (refund === 'keep' && consultationKind(raw) === 'fee') return
  if (refund) return refund === 'withdraw' ? 'order.refund' : 'other'
  if (withdrawalQuestion.test(raw)) return
  if (preventResubmission(raw) || withdrawOriginal.test(raw.trim()) || asksAboutWithdrawal.test(raw))
    return 'other'
  const withdrawal = applicationWithdrawal(raw)
  if (withdrawal) return withdrawal
  if (
    /\brefund\b/i.test(raw) &&
    !/\b(?:how (?:can|do|to)|can i|what happens if|would it be possible|is it possible)\b/i.test(raw) &&
    (/\b(?:cancel|withdraw|retract|revoke|stop|forget|never\s*mind)\s+(?:(?:processing|issuing|process|my|this|that|the|previous|earlier|pending|last|requested|request|for|a)\s+){0,8}refund\b/i.test(
      raw,
    ) ||
      /\b(?:do not|don['’]?t|did not|didn['’]?t|not|no longer)\s+(?:(?:want|wish|need|interested|in|giving|you|permission|to|receive|proceed|with|go|through|ahead|process|submit|apply|another|again|new|any|request|for|a|the|my|this|issue|asking|processing|have|get|be|given)\s+){0,10}refund\b/i.test(
        raw,
      ) ||
      /\brefund\b(?:\s+(?:request|on|for|my|order|is|[a-z0-9_-]*\d[a-z0-9_-]*)){0,7}\s+no longer (?:wanted|needed|required)\b/i.test(
        raw,
      ))
  )
    return 'order.refund'
  if (
    /\b(?:cancel|withdraw|retract|stop|never\s*mind)\s+(?:(?:my|the|that|this|previous|pending|earlier|order)\s+){0,4}cancellation\b/i.test(
      raw,
    )
  )
    return 'order.cancel'
  if (
    /^(?:请|帮我|麻烦你?|我想|我要|说的是)?(?:取消|撤回|撤销)(?:我)?(?:刚才|刚刚|上次|前面|之前|原来|先前)?(?:我)?(?:申请|提交|办理)?(?:这|那)?(?:一?[个笔])?(?:的)?退款(?:申请|请求)?/.test(
      raw.replace(/\s/g, ''),
    )
  )
    return 'order.refund'
  if (!/[不无别勿禁没算撤]/.test(raw)) return
  const clause = raw.normalize('NFKC').replace(/\s+/g, '')
  const before = denialBefore.exec(clause)
  const after = before ? null : denialAfter.exec(clause)
  const action = before?.[1] ?? after?.[1]
  // “别退了” names a refund, unlike a standalone “别” or an unrelated
  // object such as 退订. Keep the number with this clause for targeting.
  if (
    !action &&
    /(?:别|不用|不要|无需|不必|不想|不需要|不)(?:再|先|帮我|给我|继续)?退(?:(?:这|那)(?:笔|个)?(?:订单|单)|(?:订单号?|单号)?[a-z0-9_-]*\d[a-z0-9_-]*)?(?:了|啦|吧|啊|谢谢)*$/i.test(
      clause,
    )
  )
    return 'order.refund'
  if (!action) return
  if (action.includes('地址')) return 'order.address'
  if (action === '退款' || action === '退货') return 'order.refund'
  if (action === '退单') return 'order.cancel'
  if (action === '取消') {
    const object = before ? clause.slice(before.index + before[0].length) : after![2]
    if (orderObject.test(object.replace(/^订单(?=订单|单号)/, ''))) return 'order.cancel'
  }
  return 'other'
}

const CORRECTION =
  /(?:不对|说错|打错|(?<!是)不是(?:这个|那个|这笔|那笔|订单|它|要|[A-Z0-9])|更正|换(?:一|另)?(?:个|笔)订单|重来|改查|我指的是|我的意思是|应该是|actually|i meant|^(?:请|帮我)?(?:改成|改为|换成|我说的是|不是[这那]单))/i

// A Latin product or membership label following 不是 can look like a
// corrected order number. A fee question about that label has no power
// to revoke a submitted application. Explicit refusals are parsed below.
function correctsRequest(text: string) {
  if (!CORRECTION.test(text)) return false
  return !(/不是[a-z0-9]/i.test(text) && consultationKind(text) === 'fee')
}

// Avoid treating the abbreviation in "order no. SC123" as either a
// refusal or a sentence boundary. Keep "no" intact outside an actual ID.
export const expandOrderNo = (text: string) =>
  text.replace(/\border\s+no\b\.?(?=\s*[:#]?\s*[a-z0-9_-]{0,36}\d)/gi, 'order number')

// Ignore only a pause *inside* a refusal. A genuine new clause, such as
// “不要取消，改为退款”, must keep its original words and its own order.
// Chinese and English may touch without whitespace in transcripts.
const pauseOrLanguageChange =
  /(?:[\s,，。；;！!？?、：:….]+|(?<=[a-z])(?=[\u4e00-\u9fff])|(?<=[\u4e00-\u9fff])(?=[a-z]))/
const pausedNegative = new RegExp(
  '(' +
    negativeWord.source +
    modifiers.source +
    String.raw`|不\s*要|不\s*用|` +
    englishNegativeCommand.source +
    String.raw`(?:\s+(?:want|need)(?:\s+to)?)?)` +
    String.raw`${pauseOrLanguageChange.source}(?:(?:please|kindly|${modifier.source})${pauseOrLanguageChange.source})?${modifiers.source}(?=(把|将|对|给|取\s*消|退\s*[款货单]|修改|更改|变更|换|改|收货地址|地址|cancel\b|refund\b|change\b|update\b|modify\b))`,
  'gi',
)
const pausedObject = new RegExp(
  '(' +
    negativeWord.source +
    modifiers.source +
    String.raw`(?:把|将|给|(?<!不)对))[\s,，。；;！!？?、：:…\.]+(?=我|这|那|订单|单号|[a-z0-9])`,
  'gi',
)

function numberFragment(part: string) {
  const value = normalizeOrderText(part)
    .trim()
    .replace(
      /^(?:(?:for|on|about)\s+(?=order\b)|the order i mean is\s+|i (?:have )?changed my mind about\s+)/i,
      '',
    )
    .replace(/^(?:订\s*单\s*(?:号|编号)?|单\s*号|order(?:\s+number)?\b)?\s*[:#为是]?/i, '')
    .replace(/这(?:笔|个)?(?:订单|单)$/, '')
    .trim()
  return (
    !value ||
    /^(?:s\s*c|[零〇一二三四五六七八九十百千万两幺\d\s]+(?:元|块|角|分)?)(?:吧|啊|呢|了|谢谢)?$/i.test(
      value,
    ) ||
    (/\d/.test(value) && /^[#:]?\s*[a-z0-9_-]+(?:\s+\d+)*(?:吧|啊|呢|了|谢谢)?$/i.test(value))
  )
}

function clausesOf(text: string) {
  const scoped = refundWithdrawalClause(text)
  if (scoped) return [scoped]
  if (refundApplicationDecision(text)) return [text]
  const clauses = expandOrderNo(text)
    // Match mixed-language refusals in the action's language. The journal
    // and any separate replacement clause retain their original wording.
    .replace(pausedNegative, (_, prefix: string, verb: string) =>
      englishNegativeCommand.test(prefix) === /^[a-z]/i.test(verb)
        ? prefix + ' '
        : /^[a-z]/i.test(verb)
          ? "don't "
          : '不要',
    )
    .replace(pausedObject, '$1 ')
    .split(
      /(?:而是|其实是|应该是|我指的是|我说的是|我的意思是|(?=改查)|改为(?=(?:申请|办理|查|改地址|取消|退款))|[,，。；;！!？?\n]|\bbut\b|\.\s+)/i,
    )
    .flatMap((part) => {
      // ASR can omit punctuation between two refusals. Only split complete
      // denials, so "SC123 不要退款" cannot lose its leading order number.
      const pieces = part.split(
        /(?:、|同时|另外|并且|以及|还有|而且|也|又|并|和|但|(?<=[0-9０-９]))\s*(?=(?:请|我|先)?(?:不|无需|别|请勿|禁止|没))/,
      )
      return pieces.length > 1 && pieces.every(refusedOrderType) ? pieces : [part]
    })
  // A pause can separate the order number from its verb. Do not turn the
  // number into a new request, or let a split number select a different job.
  if (clauses.length < 2) return clauses
  const joined: string[] = []
  let previousRefusal: boolean | undefined
  for (const [index, part] of clauses.entries()) {
    if (!part.trim()) continue
    if (
      joined.length &&
      /^(?:还是)?(?:不用|不要|算了|不需要|不办)/.test(part.trim()) &&
      denialAfter.test((joined.at(-1)! + part).normalize('NFKC').replace(/\s+/g, ''))
    ) {
      joined[joined.length - 1] += ' ' + part
      previousRefusal = undefined
      continue
    }
    // A pause can also split the non-order object from its verb.
    if (
      /取\s*消\s*$/.test(joined.at(-1) ?? '') &&
      /^(?:我的|这个|这笔|这次)?(?:会员|订阅|预约|退款|退货)/.test(part.trim()) &&
      refusedOrderType(joined.at(-1)!) === 'order.cancel'
    ) {
      joined[joined.length - 1] += part
      previousRefusal = undefined
      continue
    }
    if (numberFragment(part)) {
      previousRefusal ??=
        !!joined.length && !!(deniedAction(joined.at(-1)!) || refusedOrderType(joined.at(-1)!))
      if (previousRefusal) {
        joined[joined.length - 1] += ' ' + part
        continue
      }
      const next = clauses[index + 1]
      if (next && (deniedAction(next) || refusedOrderType(next))) {
        clauses[index + 1] = part + ' ' + next
        continue
      }
    }
    joined.push(part)
    previousRefusal = undefined
  }
  return joined
}

function hasDenial(text: string) {
  return /[不无别勿禁没算撤]/.test(text) && clausesOf(text).some(deniedAction)
}

// Ask the runtime keyword matcher whether the verb is actually refused.
// This keeps contractions, auxiliary words and word boundaries consistent.
// A request not to change a password is unrelated to a shipping address.
export function refusedOrderType(clause: string) {
  const action = deniedAction(clause)
  if (action) return action === 'other' ? undefined : action
  if (!englishDenial.test(clause)) return
  const lower = clause.toLowerCase()
  if (
    /\brefund\b/.test(lower) &&
    (!matchesTerm(lower, 'refund') || aliasDenial.test(lower.slice(0, lower.search(/\brefund\b/))))
  )
    return 'order.refund'
  if (
    /\bcancel\b(?:\s+(?:my|the|this|that|an))?(?=\s*(?:order\b|it\b|#|[a-z]{0,8}[-_]?\d|$|[!?.]))/.test(
      lower,
    ) &&
    !matchesTerm(lower, 'cancel')
  )
    return 'order.cancel'
  const change = lower.match(
    /\b(change|modify|update)\b(?:\s+(?:my|the|this|that|shipping|delivery|billing)){0,3}\s+address\b/,
  )
  if (change && !matchesTerm(lower, change[1])) return 'order.address'
}

// No identifier permits a focused refusal. A malformed, ambiguous or
// non-order number must never fall back to the newest pending approval.
function refusalTarget(part: string) {
  const normalized = normalizeOrderText(part)
  if (incompletePrefix.test(normalized)) return null
  const tokens = normalized.match(/[a-z0-9_-]+/gi)?.filter((word) => /\d/.test(word)) ?? []
  if (/\p{N}/u.test(normalized.replace(/\d/g, ''))) return null
  if (/[零〇一二三四五六七八九十百千万两]{2,}/.test(normalized)) return null
  if (!tokens.length) return unboundOtherOrder(part, []) ? null : undefined
  if (tokens.length !== 1 || /\d\s*(?:元|块|角|分|天|件|%)/.test(normalized)) return null
  const token = tokens[0].toUpperCase()
  if (orderNumbers(normalized).includes(token)) return token
  if (!/^\d{3,24}$/.test(token)) return null
  return /(?:取消|退单|退款|退货|地址|\brefund|\bcancel)\s*\d+(?:不用|不要|不需要|算了)?(?:了|啦|吧|啊|谢谢|就好|[.!?])*\s*$|^\s*\d+\s*(?:请|我|先)?(?:不|无需|别|请勿|禁止|没)/i.test(
    normalized,
  )
    ? token
    : null
}

export function refusedOrders(text: string, parts = clausesOf(text)) {
  const refusals = new Map<string, Set<string>>()
  // Check the original sequence before a pause can hide an extra digit or
  // leave an amount in a different clause from the refused action.
  if (hasUnclearOrderDigits(text)) return refusals
  for (const part of parts) {
    const type = refusedOrderType(part)
    if (!type) continue
    const target = refusalTarget(part)
    if (target === null) continue
    const targets = refusals.get(type) ?? new Set<string>()
    if (target) targets.add(target)
    refusals.set(type, targets)
  }
  return refusals
}

type AliasTargets = Map<string, { rule: IntentRule; targets: Set<string> }>
const isOrderAlias = (rule: IntentRule, rules: IntentRule[]) =>
  rule.type !== rule.capabilityId &&
  (/^order\.(cancel|refund|address)$/.test(rule.capabilityId) ||
    (!/^order\./.test(rule.type) && !!ruleOperation(rule, rules)))
const aliasDenial = new RegExp(
  '(?:' +
    negativeWord.source +
    modifiers.source +
    '(?:' +
    deniedOrderObject.source +
    ')?' +
    '|' +
    /(?:撤回|撤销|取消)(?:我)?(?:刚才|刚刚|上次|前面|之前|原来|先前)?(?:我)?(?:申请|提交|办理)?(?:这|那)?(?:一?[个笔])?的?/
      .source +
    '|' +
    englishNegativeCommand.source +
    String.raw`(?:\s+(?:please|kindly|want|need|like|you|to|issue|request|give|me|a|an|my|the|for|process|submit|apply|get|another|new)){0,9})\s*$`,
  'i',
)
const aliasAbandoned =
  /^(?:(?:订单号?|单号|#)?\s*[a-z0-9_-]{0,36}\d[a-z0-9_-]{0,36})?\s*(?:还是)?(?:不用|不办|不要|算了|不需要|撤回|撤销)(?:办|办理|申请)?(?:了|啦|吧|啊|谢谢|[.!？。])*$/i
const linkedAlias = /^\s*(?:和|以及|与|、|或|或者|and\b|or\b)\s*/i

// A business alias names its own rule, not every other operation backed
// by the same capability. Disabled rules can still have pending approvals.
function aliasRefusals(text: string, parts: string[], rules: IntentRule[]) {
  const candidates = rules.filter((rule) => isOrderAlias(rule, rules))
  if (!candidates.length) return
  const terms = candidates
    .flatMap((rule) => rule.keywords.map((word) => ({ rule, word: word.trim().toLowerCase() })))
    .filter((item) => item.word)
    .sort((a, b) => b.word.length - a.word.length)
  // Keep independent denials scoped to each action and order even when
  // ASR omitted the comma between them.
  parts = parts.flatMap((part) =>
    part.split(
      /(?:也|同时|另外|并且|以及|还有|而且|又|并|和)\s*(?=(?:请|我|先)?(?:不要|不用|不必|别|请勿|不需要))/,
    ),
  )
  const aliases: AliasTargets = new Map()
  const remaining: string[] = []
  const unclear = hasUnclearOrderDigits(text)
  let found = false
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    const lower = part.toLowerCase()
    const separated = remaining.length > 0 && marker(remaining.at(-1)!)
    const direct = terms.filter(({ word }) => {
      const at = lower.indexOf(word)
      return (
        at >= 0 &&
        (aliasDenial.test(lower.slice(Math.max(0, at - 80), at)) ||
          aliasDenial.test(
            lower
              .slice(Math.max(0, at - 80), at)
              .normalize('NFKC')
              .replace(/\s+/g, ''),
          ) ||
          (separated && !lower.slice(0, at).trim()) ||
          aliasAbandoned.test(lower.slice(at + word.length).trim()))
      )
    })
    if (!direct.length) {
      remaining.push(part)
      continue
    }
    found = true
    if (separated) remaining.pop()
    let clause = part
    if (parts[index + 1] && numberFragment(parts[index + 1])) clause += ' ' + parts[++index]
    if (remaining.length && numberFragment(remaining.at(-1)!)) clause = remaining.pop() + ' ' + clause
    // An exact, non-action label such as “不要开票” can coexist with
    // the shorter “开票” alias. Keep that intent visible while still
    // withdrawing the alias. Never promote a matching write keyword.
    if (
      !separated &&
      rules.some(
        (rule) =>
          rule.enabled &&
          !rule.capabilityId &&
          rule.keywords.some((word) => word.trim().toLowerCase() === lower.trim()),
      )
    )
      remaining.push(part)
    if (unclear) continue
    const target = refusalTarget(clause)
    if (target === null) continue
    // A single negative can qualify a list of actions sharing an order.
    // Ambiguous keywords cannot select either of two different rules.
    let matches = direct
    let rest = lower.slice(lower.indexOf(direct[0].word))
    while (matches.length) {
      const { word, rule } = matches[0]
      if (!matches.some((m) => m.rule !== rule && m.word.length === word.length)) {
        const entry = aliases.get(rule.id) ?? { rule, targets: new Set<string>() }
        if (target) entry.targets.add(target)
        aliases.set(rule.id, entry)
      }
      rest = rest.slice(word.length)
      const link = linkedAlias.exec(rest)
      if (!link) break
      rest = rest.slice(link[0].length)
      matches = terms.filter((item) => rest.startsWith(item.word))
    }
  }
  if (found) return { act: 'correct' as const, parts: remaining, aliases }
}

// An empty set means an explicit refusal with no matching request. Never
// fall back to revoking the newest unrelated turn. Without an order number,
// limit withdrawals to the latest matching order, including suspended slots.
export function refusedIntents(
  text: string,
  session: Session,
  pendingCapabilities?: (session: Session, intentId: string) => string[] | undefined,
  parts?: string[],
  aliases?: AliasTargets,
  focus?: () => Intent[],
) {
  if (!/[不无别勿禁没算撤取]/.test(text) && !englishDenial.test(text) && !englishWithdrawal.test(text)) return
  parts ??= clausesOf(text)
  const negative = !!aliases || parts.some(deniedAction)
  if (!negative && !englishDenial.test(text) && !parts.some(refusedOrderType)) return
  // A bare "no" can decline a current clarification, not an approval from
  // a different turn. Ignore an ASR draft when identifying that question.
  if (/^no(?:[, ]+thank(?:s| you))?[.!?]?$/i.test(text.trim())) {
    const current = session.intents.findLast((i) => i.status !== 'provisional')
    if (
      current?.status === 'missing' &&
      !current.entities.orderId &&
      ['order.refund', 'order.cancel', 'order.address'].includes(current.type)
    )
      return new Set([current.id])
    return
  }
  const refusals = refusedOrders(text, parts)
  if (!refusals.size && !aliases?.size)
    return negative || parts.some(refusedOrderType) ? new Set<string>() : undefined
  const ids = new Set<string>()
  // "This order" refers to the conversational focus, not the last job
  // with the same verb. Never select a different or ambiguous order.
  const demonstrative =
    focus && /(?:这|那)(?:一)?(?:笔|个)?(?:订单|单)|\b(?:this|that)\s+order\b/i.test(text)
      ? new Set(
          focus()
            .map((i) => i.entities.orderId)
            .filter(Boolean),
        )
      : undefined
  const nearest = new Map<Set<string>, Intent>()
  const matched = new Set<Set<string>>()
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const i = session.intents[n]
    // One failed or cancelled sibling can mask a still-open write. Use
    // pending jobs (including recovered ones) before the aggregate status.
    const pending = i.status === 'missing' ? undefined : pendingCapabilities?.(session, i.id)
    const active = ['missing', 'waiting_approval', 'executing'].includes(i.status)
    if (!active && !pending?.length) continue
    const operations = new Set(pending ?? [i.capabilityId ?? ''])
    if (active) operations.add(i.type)
    const order = i.entities.orderId
    const groups = Array.from(operations, (op) => refusals.get(op))
    const alias = i.ruleId ? aliases?.get(i.ruleId) : undefined
    if (alias && alias.rule.type === i.type && operations.has(alias.rule.capabilityId))
      groups.push(alias.targets)
    for (const targets of groups) {
      if (!targets) continue
      if (!targets.size && demonstrative && (demonstrative.size !== 1 || !order || !demonstrative.has(order)))
        continue
      if (!nearest.has(targets)) nearest.set(targets, i)
      const focus = nearest.get(targets)!
      if (targets.size) {
        if (!order || !targets.has(order)) continue
      } else if (order !== focus.entities.orderId || (!order && i !== focus)) continue
      ids.add(i.id)
      matched.add(targets)
    }
  }
  // A customer can refuse a pending clarification while supplying the
  // previously missing number. Prefer an exact pending order if one exists.
  for (const [targets, focus] of nearest) {
    if (!targets.size || focus.entities.orderId || focus.status !== 'missing') continue
    if (!matched.has(targets) && ![...targets].some((id) => /^\d+$/.test(id))) ids.add(focus.id)
  }
  return ids
}

// Parse pauses once per decision. Keep this result local to the input.
// Never reuse it across customers, changed topic filters or policy runs.
export function parseSpeech(
  raw: string,
  config: Interruption,
  rules?: IntentRule[],
): {
  act: ReturnType<typeof classifySpeech>
  parts?: string[]
  aliases?: AliasTargets
  processing?: ReturnType<typeof processingControl>
} {
  const text = raw.trim()
  const act = classifySpeech(text, config)
  if (act === 'correct' || act === 'normal') {
    if (renewedRequest(text)) return { act: 'normal' }
    const processing = processingControl(text)
    if (processing) return { act: 'correct', parts: [], processing }
  }
  // In a single question a negative service description can qualify
  // the rate (e.g. refund without returning the item). Do not substitute
  // a withdrawal for it. A separate stop command keeps its own scope.
  if (
    act === 'normal' &&
    /^(?:请问)?(?:(?:仅|只)?退款不退货|不办(?:理)?退款|不取消订单|不改地址)[^，。；,;!?！？]{0,36}(?:手续费|费用)(?:是多少|多少|怎么算|怎么收|吗)[?？。 ]*$/.test(
      text,
    )
  )
    return { act, parts: [] }
  const correction = act === 'correct' || (act === 'normal' && correctsRequest(text))
  if (
    correction ||
    (act === 'normal' &&
      (/[不无别勿禁没算撤取保]/.test(text) ||
        englishDenial.test(text) ||
        englishWithdrawal.test(text) ||
        /\bkeep\b/i.test(text)))
  ) {
    const alias = rules && aliasRefundDecision(text, rules)
    if (alias === 'keep' && !refundWithdrawalClause(text))
      return { act: 'correct', parts: [], aliases: new Map() }
    if (alias && alias !== 'keep' && !hasUnclearOrderDigits(text)) {
      const target = refusalTarget(alias.clause)
      if (target)
        return {
          act: 'correct' as const,
          parts: [],
          aliases: new Map([[alias.rule.id, { rule: alias.rule, targets: new Set([target]) }]]),
        }
    }
    const parts = clausesOf(text)
    const scoped = rules && aliasRefusals(text, parts, rules)
    if (scoped) return scoped
    if (correction || parts.some(deniedAction) || parts.some(refusedOrderType))
      return { act: 'correct' as const, parts }
    return { act, parts }
  }
  return { act }
}

export function dialogueAct(raw: string, config: Interruption = defaultInterruption) {
  return parseSpeech(raw, config).act
}

export function isCorrection(text: string, config: Interruption = defaultInterruption) {
  return !hasDenial(text) && (classifySpeech(text, config) === 'correct' || correctsRequest(text))
}

export function revisedText(text: string, config: Interruption = defaultInterruption, rules?: IntentRule[]) {
  const renewed = renewedRequest(text)
  if (renewed) return renewed
  const { act, parts } = parseSpeech(text, config, rules)
  return act === 'correct' ? replacementText(text, parts) : text.trim()
}

export function replacementText(text: string, parts = clausesOf(text)) {
  // Drop only the rejected clause. Preserve the requested replacement.
  const revised = parts
    .filter(
      (part) =>
        part.trim() &&
        !deniedAction(part) &&
        !refusedOrderType(part) &&
        !/(?<!是)不是|不对|说错|打错/.test(part),
    )
    .join('，')
    .trim()
  const number = revised.replace(
    /^(?:请|帮我)?(?:改成|改为|换成|更正(?:一下)?(?:为)?|换(?:一|另)?(?:个|笔)订单)[，,：:\s]*/,
    '',
  )
  return number !== revised && orderReference(number).slotOnly ? number : revised
}
