import { asksForOutcome, explicitReapplication } from './orderInquiry.ts'
import type { IntentRule } from '../shared.ts'

// The journal and text conditions keep the customer's wording. Normalize
// only the view used to bind an order. Never join arbitrary digit groups.
export function normalizeOrderText(text: string) {
  return text
    .normalize('NFKC')
    .replace(/(?<![a-z0-9_-])(?:s[ \t]+c[ \t]*|sc[ \t]+)(\d{3,24})(?![a-z0-9_-])/gi, 'SC$1')
}

export const explicitQuery =
  /查|看|物流|进度|状态|到哪|哪里|哪个|哪一|什么商品|什么产品|什么时候|发货了吗|发了[吗没]|快递|track|status|where|\b(?:what|which|whose|check|look up|show|view|query)\b/i
export const unclearOrder = '未能确认完整订单号，请注明“订单号”并提供完整号码。'
// Preserve short custom IDs (SC123, SC404404). A lone prefix or the
// beginning of a date-shaped SC order must not select the previous order.
export const incompletePrefix = /(?<![a-z0-9_'’-])s(?:[ \t]*c(?:\d{1,2}|20\d{2,5})?)?(?![a-z0-9_-])/i

const identifiers =
  /(?:订单(?:编号|号码?)?|单号|order(?:\s*(?:number|no\.?))?|#)\s*(?:[为是:#]|叫|is\b)?\s*([a-z0-9][a-z0-9_-]{2,36})(?![a-z0-9_-])|(?<![a-z0-9_-])([a-z]{1,8}[-_]?\d{3,24})(?![a-z0-9_-])/gi
const slot =
  /^(?:继续|刚才的?|之前的?)?\s*(?:(?:我的)?(?:订单(?:编号|号码?)?|单号)|(?:my\s+)?order(?:\s+(?:number|no\.?))?|#)?\s*(?:为|就是|是|is\b|:)?\s*[a-z0-9_-]{3,37}\s*[。!.]?$/i

// Another order is a new target. Neither an earlier turn nor a separate
// lookup in this turn can supply its missing ID. Preserve explicit labels
// such as “取消另一笔订单，单号是 SC...” and their original spelling.
const otherOrder =
  /(?:另\s*(?:外)?|别的|其他|其它|其余|剩余|不同的|还有|再来|[上下前后]一|第[一二三四五六七八九十两\d]+)\s*(?:的|那|这)?\s*(?:一|两)?\s*(?:笔|件|个|张|份|订单|单)|不是(?:这|那)(?:一)?(?:单|笔|个订单)|\b(?:another|different|other|previous|next|first|second)\s+(?:orders?|ones?)\b/i
export const previousOrder =
  /(?:上|前)\s*一\s*(?:笔|个订单|单|个申请)|\b(?:previous|earlier|last|prior)\s+(?:order|request|one|refund|cancellation)\b/i

// Asking about the outcome of an earlier change never authorizes a new
// one. Keep these status checks separate from eligibility and policy FAQs.
const statusAfter =
  /(?:退款|退货|取消(?:订单)?|退单|改地址|修改地址)\s*(?:申请)?(?:的)?\s*(?:进度|状态|结果|记录|到[账帐]时间|到哪|(?:什么时[候间]|何时|几时|多久)(?:能|可以|才)?到[账帐]|(?:成功|完成|处理|到[账帐])?(?:了[吗么没嘛]|没(?:有|啊|呢|[?？。]|$)|了\s*[?？])|(?:是否|有没有)成功)/
const statusBefore =
  /(?:已(?:经)?|是不是|是否|有没有|没)\s*(?:申请)?(?:退款|取消(?:订单)?|退货|退单)(?:了|过|成功|完成|[?？。,，]|$)/
const statusEnglish =
  /\b(?:refund|cancellation|return)\s+(?:status|progress)|\b(?:was|has|is|did)\b[^,.!?，。！？]{0,60}\b(?:cancelled|canceled|refunded)\b/i
const trackingEnglish =
  /\b(?:check(?:ing)?|track(?:ing)?|update on|updates on|already (?:applied for|requested)|submitted|has my|is my|did my|what happened to|waiting for)\s+(?:(?:on|my|the|this|a|an|earlier|pending)\s+){0,4}(?:refund|cancellation|return)\b|\b(?:refund|cancellation)\s+(?:pending|approved|processed|gone through|denied|issued|received|completed)\b|^\s*refund(?:\s+(?:order\s+)?[a-z]{0,8}\d+)?\s*[?？]\s*$/i
const outcome =
  /(?:没(?:有)?(?:收到|拿到|等到)|还没(?:有)?|何时|什么时候|几时|为什么|怎么还|是否|有没有|已经|被)\s*(?:给我|成功|办理|申请|完成|处理|了|的|我的|这笔|订单|\s){0,6}(?:退款|退货|取消|改地址)|(?:退款|退货|取消(?:订单)?|退单|改地址)\s*(?:是否|有没有|怎么还没|为什么没|还没|没|已|已经|多久|何时|什么时候)?\s*(?:到[账帐]|退回|处理完|完成|成功)(?:了|没|吗|呢|时间|[?？]|$)|\b(?:where|when|why|status|progress|received|receive)\b[^,.!?，。！？]{0,56}\b(?:refund|cancellation|return)\b/i
export function orderStatusQuestion(text: string, rule?: IntentRule): boolean {
  if (explicitReapplication(text)) return false
  if (asksForOutcome(text, rule)) return true
  if (
    statusAfter.test(text) ||
    statusBefore.test(text) ||
    statusEnglish.test(text) ||
    trackingEnglish.test(text) ||
    outcome.test(text)
  )
    return true
  if (
    /(?:退款|退货|退单|取消(?:订单)?|改地址)\s*(?:(?:订单号?|单号)?\s*[a-z]{0,8}\d{3,24}\s*)?(?:申请|请求|处理)?(?:现在)?(?:怎么样了|进展如何|进展怎么样|到哪一步|办好了吗|进度|状态|结果|是否到账|有没有到账|到账了吗|已到账|到账了没|什么时候到账)/i.test(
      text,
    )
  )
    return true
  // Classify the alias in the same grammatical position as the built-in
  // operation. Never substitute a keyword in the journal or the tool input.
  if (rule && rule.type !== rule.capabilityId) {
    const lower = text.toLowerCase()
    for (const term of rule.keywords) {
      const word = term.trim().toLowerCase()
      if (!word) continue
      const at = lower.indexOf(word)
      if (at < 0) continue
      const before = lower.slice(0, at)
      const after = lower.slice(at + word.length)
      if (
        /(?:能否|能不能|能|可以|可不可以|有没有|是否)\s*$/.test(before) ||
        /^(?:申请)?\s*(?:了吗|了没|成功|进度|状态|政策|规则|条件|结果|流程|到账|多久|手续费)/.test(
          after.trim(),
        )
      )
        return true
      if (orderStatusQuestion(before + '退款' + after) || orderStatusQuestion(before + 'refund' + after))
        return true
    }
  }
  return false
}

const boundary = /[,，。;；!?！？]|(?:同时|顺便|以及|还有)/
export function unboundOtherOrder(text: string, ids: string[]) {
  const target = otherOrder.exec(text)
  if (!target) return false
  if (ids.length !== 1) return true
  const suffix = normalizeOrderText(text.slice(target.index + target[0].length)).toUpperCase()
  const position = suffix.indexOf(ids[0])
  if (position < 0 || explicitQuery.test(suffix.slice(0, position))) return true
  const tail = suffix.split(boundary)
  return tail.length > 1 && !tail[0].includes(ids[0]) && !tail.some((c) => orderReference(c).slotOnly)
}

// Only an independently identified clause may still run when a different
// order is missing its ID. The dispatch guard uses this same boundary.
export function identifiedOrderClause(text: string, ids: string[]) {
  if (ids.length !== 1) return
  const parts = text.split(boundary)
  if (parts.length < 2 || parts.length > 16) return
  const owners = parts.filter((part) => !otherOrder.test(part) && orderNumbers(part).includes(ids[0]))
  if (owners.length === 1) return owners[0].trim()
}

// An arbitrary statement containing an ID is not an answer to a write
// clarification. Only direct slot replies may silently inherit a write.
export function answersOrderSlot(text: string, slotOnly: boolean, corrections?: string[]) {
  // A configured correction may introduce the answer, but it cannot
  // turn an arbitrary follow-up question into a confirmation.
  if (!slotOnly && corrections && /[0-9０-９]/.test(text)) {
    const input = normalizeOrderText(text).trim().toLowerCase()
    if (
      corrections.some((word) => {
        const prefix = word.normalize('NFKC').trim().toLowerCase()
        return (
          prefix &&
          input.startsWith(prefix) &&
          orderReference(input.slice(prefix.length).replace(/^[,。.:\s]+/, '')).slotOnly
        )
      })
    )
      return true
  }
  return (
    slotOnly ||
    /^(?:(?:是|就是|我的)?(?:昨天|昨日)(?:的)?(?:那笔|那一笔|订单|单)?|yesterday(?:'s order)?)[。!.]?$/i.test(
      text.trim(),
    )
  )
}

// Treat dictated digits and digits separated by ASR pauses as evidence of
// an unfinished reference. Never concatenate them or guess an SC prefix.
const spokenNumerals = '零〇○幺一二三四五六七八九两十百千万壹贰叁肆伍陆柒捌玖拾佰仟'
const numeral = '[0-9' + spokenNumerals + ']+'
const orderSignal = new RegExp(numeral + '|[s单o]', 'i')
// A compatibility character (full-width numbers, circled digits, etc.)
// can introduce a signal during normalization. Only reject raw inputs
// known to be unchanged by NFKC and free of any digit or label.
const rawOrderSignal = new RegExp(orderSignal.source + '|[^\\x00-\\x7f\\u4e00-\\u9fff]', 'i')
const numberRuns = new RegExp(numeral + '(?:[\\s,、。.;:!?]+' + numeral + ')*', 'g')
const currency = /^\s*(?:元|块|毛|角|分(?:钱|(?=\s|$|[.,。!?]))|%)/
const measure = /^\s*(?:件|个|份|笔|次|箱|套|包|年|月|日|号|周|天|小时|分钟|点|时|秒|栋|室|楼|单元)/
const clock = /(?:^|[\s,、。.;:!?])(?:[01]?\d|2[0-3]):[0-5]\d$/
const label = /订\s*单\s*(?:编\s*号|好(?=\s*[是试]))|单\s*号(?:\s*码)?|\border\s+(?:number|no\b\.?)/gi
// After normalization, any Arabic digits form a single trailing run
// unless a digit has a non-digit successor. A pause, currency, measure
// or dash therefore still takes the full path, as do labels and speech.
const complexNumber = new RegExp(label.source + '|[' + spokenNumerals + ']|\\d\\D', 'i')
function unclearDigits(text: string) {
  // General knowledge and short conversational inputs usually contain
  // neither a numeric reference nor a label. Skip both match iterators.
  if (!orderSignal.test(text)) return false
  if (incompletePrefix.test(text)) return true
  if (!complexNumber.test(text)) return false
  // “取消订单” can refer to the current order. “取消订单，单号是…”
  // announces a different reference, even if ASR ended the turn early.
  for (const m of text.matchAll(label)) {
    const after = text
      .slice(m.index + m[0].length)
      .replace(/^[\s,、。.;:!?#为是叫试]+/, '')
      .replace(/^is\s+/i, '')
    const id = /^[a-z0-9][a-z0-9_-]{2,36}(?![a-z0-9_-])/i.exec(after)?.[0]
    if (!id || !/\d/.test(id) || (/^\d+$/.test(id) && measure.test(after.slice(id.length)))) return true
  }
  // A pause after four digits can also come back as a hyphen.
  if (/(?<!\d)\d{4}[-‐–—]\d{4}(?!\d)/.test(text)) return true
  let amountAt: number | undefined
  let previousEnd = 0
  for (const { 0: digits, index } of text.matchAll(numberRuns)) {
    const before = text.slice(previousEnd, index)
    previousEnd = index + digits.length
    const tail = text.slice(previousEnd)
    if (currency.test(tail)) {
      // A separate fee can coexist with a named order. A refund amount
      // cannot borrow a number from a later request or an earlier turn.
      if (/(?:退款|退货|退单|取消|\brefund|\bcancel)\s*:?\s*$/i.test(before)) return true
      amountAt ??= previousEnd
      continue
    }
    if (/^\d+$/.test(digits) || measure.test(tail)) continue
    if (clock.test(digits) || (/\d{4}$/.test(digits) && /^[-/]\d{1,2}[-/]\d{1,2}(?!\d)/.test(tail))) continue
    // Do not interpret a normal phrase such as “一定” or “一起” as a
    // detached final digit, even when it follows an order and a pause.
    if (/(?:^|[\s,、。.;:!?])一$/.test(digits) && /^(?:定|起|并|下|样|直|会|般|共)/.test(tail)) continue
    if (digits.length === 1 && /(?:周|星期|礼拜)$/.test(before)) continue
    if (/^[点时]\s*$/.test(before) && /^[零一二三四五六七八九十]{1,3}$/.test(digits)) continue
    if (/^[十百千万]+$/.test(digits) && !/^\s*(?:$|[。.!?])/.test(tail)) continue
    if (digits.length > 1 || /^\s*(?:$|[。.,、;:!?]|吧|啊|呢|了|谢谢)/.test(tail)) return true
  }
  if (amountAt === undefined) return false
  // A stated purchase price and a fully numbered new request may
  // coexist. Do not relax the amount rule for partial refunds, limits,
  // voice continuations or an identifier supplied by another lookup.
  if (
    /^(?:我(?:刚)?买了?|我的?)?(?:(?:商品|订单|产品)?(?:价值|总价|原价))\s*\d{1,7}(?:\.\d{1,2})?\s*元(?:的[\u3400-\u9fff]{1,12})?[,。;]\s*我?(?:现在|请|确认|正常|申请|办理|帮我){1,4}退款\s*SC\d{8}[。.！!]?$/i.test(
      text,
    ) &&
    !/元的[^,。;]*(?:退|费|取消|改址|订单|条件|如果|不|只|才|别|收|扣|没|未|等|先)/.test(text)
  )
    return false
  for (const m of text.matchAll(identifiers))
    if (m.index + m[0].length < amountAt && /\d/.test(m[1] || m[2])) return false
  return true
}

// Withdrawals must check the whole utterance before punctuation can split
// an extra digit into a separate clause.
export function hasUnclearOrderDigits(text: string) {
  return unclearDigits(normalizeOrderText(text))
}

// An incomplete reference differs from an omitted one. Only omission may
// inherit a previous order, including when a named continuation is resolved.
export function orderReference(text: string) {
  if (!rawOrderSignal.test(text)) return { ids: [] as string[], ambiguous: false, slotOnly: false }
  const normalized = normalizeOrderText(text).trim()
  // A complete native order ID has no other slots, currency, amount
  // or spoken-number ambiguity. Keep the full grammar for every label.
  if (/^sc\d{8}$/i.test(normalized))
    return { ids: [normalized.toUpperCase()], ambiguous: false, slotOnly: true }
  const ids: string[] = []
  // A bare amount or number after a write verb cannot be reassigned to
  // an order found in another clause. Address numbers are separate slots.
  let ambiguous =
    /(?:退款|退货|退单|取消|\brefund|\bcancel)\s*[:：]?\s*\d/i.test(normalized) || unclearDigits(normalized)
  if (/\d/.test(normalized)) {
    // The scan is synchronous and exhausts the pattern. Most turns
    // contain only a single ID and do not need a set or match iterator.
    let seen: Set<string> | undefined
    identifiers.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = identifiers.exec(normalized))) {
      const id = (m[1] || m[2]).toUpperCase()
      if (!/\d/.test(id)) continue
      const tail = normalized.slice(m.index + m[0].length)
      if (
        currency.test(tail) ||
        (/^\d+$/.test(id) && measure.test(tail)) ||
        /^\d{4}-\d{1,2}-\d{1,2}$/.test(id)
      )
        ambiguous = true
      if (!ids.length) ids.push(id)
      else if (ids[0] !== id) {
        seen ??= new Set<string>()
        if (!seen.has(id)) ids.push(id)
        seen.add(id)
      }
    }
    // A list can continue a labelled order without repeating its prefix.
    // Do not treat quantities, fees or address numbers as another order.
    if (ids.length && /还是|或|和|、|\bor\b/i.test(normalized)) {
      const listed = new Set(ids)
      for (const item of normalized.matchAll(
        /([a-z0-9_-]{3,37})\s*(?:还是|或者|或是|或|和|、|\bor\b)\s*(\d{3,24})(?![a-z0-9_号栋室])/gi,
      )) {
        const tail = normalized.slice(item.index + item[0].length)
        if (listed.has(item[1].toUpperCase()) && !currency.test(tail) && !measure.test(tail))
          listed.add(item[2])
      }
      if (listed.size > ids.length) ids.splice(0, ids.length, ...listed)
    }
    // A direct slot reply can consist of the number alone. With an action,
    // an unlabelled number may be an amount or a truncated reference.
    if (/^\d{3,24}\s*[。.!]?$/.test(normalized)) ids.push(normalized.match(/^\d+/)![0])
    if (
      !ids.length &&
      !/(?:省|区|市|路|街|道|县|巷|栋|号楼)[^，。;；]{0,24}\d+\s*(?:号|弄|栋|室|楼|单元)/.test(normalized)
    )
      ambiguous = true
  }
  if (ambiguous) ids.length = 0
  return {
    ids,
    ambiguous,
    slotOnly:
      ids.length === 1 && slot.test(normalized.replace(/[,，]\s*(?:麻烦了|谢谢您?|thanks)[。!.！ ]*$/i, '')),
  }
}

export function orderNumbers(text: string) {
  return orderReference(text).ids
}

// A number followed by an explicit abandonment is not an answer to a
// missing slot. A general stop configured by the customer takes precedence.
export function declinesSlot(text: string) {
  const end = /(?:还是)?(?:不用了|不要了|不需要了|不办了|不用办了|算了)[。.!！\s]*$/.exec(text)
  if (!end) return false
  const before = text.slice(0, end.index).replace(/[,，。;；\s]+$/, '')
  return !before || orderReference(before).slotOnly
}

export function extractAddress(text: string): string | undefined {
  const match = text
    .replace(/(?:改成|换成|改为)\s*(?=(?:修改|更改|变更)?(?:收货)?地址(?:改为|是|为|[:：]))/, '')
    .match(
      /(?:地址(?:改|换|修改|是(?!否)|为|到|[:：])|(?:改|换|寄|送)(?:成|到|为))\s*(?:成|为|是|到|[:：])?\s*([^，,。!！?？;；]{4,150})/u,
    )
  const value = match?.[1]?.trim()
  if (!value) return
  // A trailing spoken order number belongs to the order slot only. Do
  // not normalize the customer's address or remove apartment numbers.
  const suffix = /(?:\s+|(?:订单号?|单号)\s*[是为:：]?\s*)[sｓＳ]\s*[cｃＣ]\s*[0-9０-９]{8}$/i.exec(value)
  if (!suffix) return value
  const address = value.slice(0, suffix.index).trim()
  return address.length >= 4 ? address : undefined
}
