import { refundApplicationDecision } from './submissionScope.ts'

// Only for identifying the object. Never repair a broken order number
// when deciding which application to withdraw.
function spoken(text: string) {
  return text
    .normalize('NFKC')
    .trim()
    .replace(/(?<=[\u3400-\u9fff])[\s,、。]+(?=[\u3400-\u9fff])/g, '')
}

// Asking not to repeat a fee question is not permission to charge.
export function skipsFeeQuestion(text: string) {
  if (!/[费价]/.test(text) || !/[问询]/.test(text)) return false
  const compact = text.replace(/\s+/g, '')
  return /(?:费用|手续费|服务费|收费|价格)(?:我|你们?)?(?:先|就)?(?:不用|不必|无需|别|不要|不想|不)(?:再|继续|反复)?(?:问|询问)|(?:不用|不必|无需|别|不要|不想|不)(?:再|继续|反复)?(?:问|询问)(?:我|你们?)?(?:费用|手续费|服务费|收费|价格)/.test(
    compact,
  )
}

function paymentObject(value: string) {
  if (!/取消|撤回|撤销|撤消|收回|撤单|(?:说|指)的是/.test(value)) return false
  const v = value.replace(/\s+/g, '')
  if (refundApplicationDecision(value) === 'withdraw') return false
  // Payment describes the state of the order only when the command
  // explicitly targets that order. A following payment is a new object.
  // Strip only a complete past-tense attribute, never a payment object
  // following the order or a separate payment instruction.
  if (
    /取消(?:这笔|这个|该)?(?:已经?(?:支付|付款)的?)?订单(?:号?SC\d{8})?(?:上面?|里面?|中|对应)?的?(?:(?:本月|上月|今天|昨天|上一笔|这笔|那笔|本次|首期)的?)?(?:已经?扣过的款|预付的钱|转账|分期还款|扣费(?!多少|怎么收|是多少|怎么算)|错扣的费用)/i.test(
      v,
    )
  )
    return true
  const orderOnly = v.replace(/已(?:经)?(?:付款|支付)过?的?(?=(?:那笔|这笔|这个)?订单)/, '')
  if (
    orderOnly !== v &&
    !/支付|付款|扣费|扣款|分期|收费|缴费|续费|费用|手续费|代扣|订阅/.test(orderOnly) &&
    /(?:订单(?:号)?SC\d{8}|SC\d{8}是订单)/i.test(orderOnly)
  )
    return false
  if (
    /^订单SC\d{8}(?:我)?已(?:经)?(?:付款|支付)过?了?[,。]?(?:还是)?(?:麻烦您?|请)?取消(?:一下)?[!。.]?$/i.test(
      v,
    )
  )
    return false
  if (
    /^(?:(?:请)?帮我取消已(?:经)?(?:付款|支付)的?订单SC\d{8}|SC\d{8}已(?:经)?(?:付款|支付)[,。]?订单请取消|我已(?:经)?(?:付款|支付)[,。]?(?:请)?帮我把订单SC\d{8}取消(?:一下)?)[!。.]?$/i.test(
      v,
    )
  )
    return false
  if (/取消(?:这笔|这个|该)?订单(?:号?SC\d{8})?(?:的)?已(?:经)?(?:支付|付过)的(?:那|这)笔款/i.test(v))
    return true
  if (
    /取消(?:这笔|这个|该)?订单(?:号?SC\d{8})?(?:上面?|里面?|中|对应)?的?(?:刚才|刚刚|之前|上次)?(?:这|那|本|第)?(?:[一二三四五六七八九十0-9]?[笔个项次])?的?(?:线上|在线|线下|微信|银行卡|信用卡|余额|支付宝|刷卡|重复的?|自动|原来?的?|尾款|绑定的|申请的|待|预|首)?(?:付款|支付|扣款|扣费|(?:消费)?分期)(?!多少|怎么收|是多少|怎么算)/i.test(
      v,
    )
  )
    return true
  if (
    /^(?:我)?不是取消(?:缴费|扣费)(?:我是说|是)取消订单SC\d{8}[。!.]?$|^(?:我要)?取消订单SC\d{8}本身不是取消自动缴费[。!.]?$/i.test(
      v,
    )
  )
    return false
  // Also guard a missing ID. Otherwise "cancel the order's payment"
  // could leave a high-risk order slot for the next bare number.
  if (
    /取消(?:这笔|这个|该)?订单的(?:支付|付款|扣款|扣费|收费|费用|手续费)(?!多少|怎么收|是多少|怎么算)/.test(v)
  )
    return true
  // Without an explicit order object, colloquial word order is
  // unreliable. A payment noun and a cancellation cannot open an
  // implicit order slot. Leave price inquiries on the consultation path.
  if (
    /取消/.test(v) &&
    !/取消(?:我的?|这笔|该)?(?:退款|退货|撤单)申请/.test(v) &&
    /扣费|扣款|付款|支付|手续费|费用|收费/.test(v) &&
    !/取消(?:这个|这笔|这张)?订单|订单(?:号是?)?(?:SC\d{8})?本身取消|多少|怎么收|收不收|需要(?:收取?|支付)?(?:手续费|费用|收费)|要不要|是否|免费|如果|只要|不超过/i.test(
      v,
    )
  )
    return true
  // A payment or subscription alone says nothing about an order change.
  if (
    /缴费|交费|缴款|代缴|(?<!手)续费|连续包月|代收协议|自动转账|付款方式|自动收费|服务费|手续费扣款|手续费缴纳|(?:手续费|扣款|扣费)(?:协议|申请(?!取消订单|退款)|功能)/.test(
      v,
    )
  )
    return true
  if (
    /(?:说|指)的是(?:手续费|费用|扣费|扣款|收费|付款|支付)|取消(?:一下|的?只?是)?(?:这笔|它的)?(?:手续费|费用|扣费|扣款|收费|付款|支付|这个同意)/.test(
      v,
    )
  )
    return true
  if (
    /取消(?:订单号?)?SC\d{8}(?:上的?|的)?(?:扣费|扣款|费用|手续费|支付|付款|收费)(?:项目|吧|了|一下|掉)?(?:[。!.?]|$)/i.test(
      v,
    )
  )
    return true
  return /(?:手续费|费用|扣费|扣款|收费|支付|付款)(?:麻烦(?:您|你)?|请|我(?:想|要)|给我|可以|怎么|先)?取消(?!订单|这笔订单|SC\d)/i.test(
    v,
  )
}

// A mention of cancelling a debit mandate is not an instruction to cancel
// an order. This broad check can only stop planning. A withdrawal needs
// the complete affirmative grammar below, plus one matching pending job.
export function revocationCue(text: string) {
  if (skipsFeeQuestion(text)) return true
  if (!/[撤取收说指]|不再授权|不算了|\b(?:revoke|withdraw|cancel)\b/i.test(text)) return false
  const value = spoken(text)
  if (paymentObject(value)) return true
  if (!/撤回|撤销|撤消|收回|取消|给撤了|不再授权|不算了|撤单|\b(?:revoke|withdraw|cancel)\b/i.test(value))
    return false
  if (
    /\b(?:authori[sz]ation|consent|autopay|permission|mandate|subscription|auto[ -]?(?:renewal|payment))\b/i.test(
      value,
    )
  )
    return true
  // Explicitly authorizing the order action has the opposite direction.
  if (/^我(?:已|明确)?授权(?:你|你们)?(?:帮我)?取消订单\s*SC\d{8}[。!.]?$/i.test(value)) return false
  if (/之前我同意的手续费现在撤回/.test(value)) return true
  if (
    /授权|许可|自动(?:续费|续订|扣|支付|付款)|免密|代扣|代付|订阅|(?:扣费|扣款|支付|续费)协议/.test(value)
  ) {
    return !/^(?:我)?(?:已经?)?明确授权扣(?:手续)?费[,。;]?\s*(?:请|帮我|继续|申请|办理|提交|直接|立即){0,4}取消订单\s*SC\d{8}[。!.]?$/i.test(
      value,
    )
  }
  if (/(?:的)?(?:手续费|费用|扣费|扣款)(?:请|先|我)?取消(?:一下)?[。!.]?$/.test(value)) return true
  return /(?:撤回|撤销|收回|取消)[\s\S]{0,60}(?:(?:手续费|费用|扣费|扣款|报价).{0,5}(?:同意|确认)|确认的(?:手续费|费用|报价))|确认的(?:手续费|费用|报价)不算了|(?:手续费|费用|扣费|扣款|报价)(?:的)?(?:同意|确认)(?:我|请|先)?(?:撤回|撤销|收回|取消)|取消(?:订单号?)?\s*SC\d{8}\s*(?:的)?(?:手续费|费用|扣费|扣款)(?:吧|一下)?(?:[。!.]|$)/i.test(
    value,
  )
}

type Scope = { orderId?: string; retainedOrderId?: string; operation?: 'order.cancel' | 'order.refund' }
function operation(name?: string): Scope['operation'] {
  return name === '退款'
    ? 'order.refund'
    : name === '取消订单' || name === '撤单'
      ? 'order.cancel'
      : undefined
}

// Keep payment mandates and unrelated business permissions outside this
// grammar. They need clarification and cannot close a pending application.
const authorization =
  /^(?:(?:手续费(?:扣款)?|费用|扣费|扣款|代扣|报价)(?:的)?(?:同意|确认|授权)|授权扣款|确认的(?:手续费|费用|报价))$/

function target(subject: string): Scope | undefined {
  const named =
    /^(?:(退款|取消订单)(?:的)?)?(?:订单号?)?(SC\d{8})(?:这笔的?|原来给的|刚才的|之前的|的)?(?:这笔)?(?:(退款|取消订单)(?:的)?)?(.+)$/i.exec(
      subject,
    )
  if (named) {
    if ((named[1] && named[3]) || !authorization.test(named[4])) return
    return { orderId: named[2].toUpperCase(), operation: operation(named[1] ?? named[3]) }
  }
  if (authorization.test(subject)) return {}
}

function spokenCommand(input: string): Scope | undefined {
  // Remove speech pauses only inside a complete, anchored instruction.
  // A second ID, a question or a qualifier cannot be discarded as filler.
  const v = input
    .replace(/[,、。]/g, '')
    .replace(/^(?:你好|您好|不好意思|我决定了|好的)/, '')
    .replace(/(?:麻烦了|谢谢(?:你们?|您)?啊?|多谢|其他(?:订单都别动|不变|申请保留)|别的都不变)$/, '')
    .replace(/(?:可以了|吧)$/, '')
  const named =
    /^(?:订单号是(SC\d{8})我收回刚才的(?:费用|扣费|手续费)授权|(SC\d{8})之前我同意的手续费现在撤回)$/i.exec(v)
  if (named) return { orderId: (named[1] ?? named[2]).toUpperCase() }
  const previous =
    /^(?:我刚才同意订单(SC\d{8})收手续费|我不同意订单(SC\d{8})的扣费了)(?:现在)?撤回(?:这个)?授权$/i.exec(v)
  if (previous) return { orderId: (previous[1] ?? previous[2]).toUpperCase() }
  const request = v
    .replace(/^(?:授权扣费我不同意了|我之前说过退款现在麻烦你不要再扣我手续费|我刚刚同意收取手续费)/, '')
    .replace(/^(?:我)?(?:现在)?(?:先|想要|想|要|正式|决定|只|仅)?(?:麻烦|劳烦|请)?(?:您|你)?(?:帮我)?/, '')
  const front =
    /^(?:撤回|撤销|撤消|收回|取消)(?:一下)?(?:我)?(?:之前|刚才|原来)?(?:我)?(?:的)?(?:对)?(?:这笔)?(.+)$/.exec(
      request,
    )
  if (front) return target(front[1])
  const back =
    /^(?:把|将)?(.+?)(?:麻烦(?:您|你)?|请|给我|我现在要|我想|现在|先|不算了我要)?(?:撤回|撤销|撤消|收回|取消|给撤了)(?:一下|掉|了)?$/.exec(
      request,
    )
  if (back) return target(back[1])
}

function command(input: string): Scope | undefined {
  return literalCommand(input) ?? spokenCommand(input)
}

function literalCommand(input: string): Scope | undefined {
  const end = /^(?:我)?不再授权扣(SC\d{8})的(?:手续费|费用)$/i.exec(input)
  if (end) return { orderId: end[1].toUpperCase() }
  const after =
    /^(这笔退款)?(?:我)?(?:撤回|撤销|收回|取消)?((?:手续费|扣费|费用)授权)(先撤回|请取消)?[,]?(?:订单号?)?(SC\d{8})$/i.exec(
      input,
    )
  if (after && (after[3] || /撤回|撤销|收回|取消/.test(input)))
    return { orderId: after[4].toUpperCase(), operation: after[1] ? 'order.refund' : undefined }
  const correction =
    /^(?:我不是要)?取消订单(SC\d{8})[,。](?:不对,我要|是)(?:撤回|取消)(?:手续费|费用|扣费)授权$/i.exec(input)
  if (correction) return { orderId: correction[1].toUpperCase() }
  const front =
    /^(?:我)?(?:现在)?(?:只|请|想|要|想要|请帮我|麻烦)?(?:撤回|撤销|撤消|收回|取消)(?:一下)?(?:我)?(?:之前|刚才|原来)?(?:我)?(?:的)?(?:对)?(?:这笔)?(.+)$/.exec(
      input,
    )
  if (front) return target(front[1])
  const back = /^(?:麻烦|请)?(?:把|将|只有)?(.+?)(?:请|我|先)?(?:撤回|撤销|收回|取消)(?:一下)?$/.exec(input)
  if (back) return target(back[1])
  if (/^(?:之前|刚才)?确认的(?:手续费|费用|报价)不算了$/.test(input)) return {}
}

// Only a complete hold or an independently scoped status question may
// accompany a reversal. Do not silently cut away a hedge or a negation.
function pairedAuthorization(input: string): Scope | undefined {
  const parts = input.split(/[,;。]/)
  if (parts.length !== 2) return
  for (const [i, part] of parts.entries()) {
    const implicit = /^(?:只|仅)(?:撤回|撤销)(退款|取消订单)的?(?:手续费|费用|扣费)授权$/.exec(part)
    const scope = implicit ? { operation: operation(implicit[1]), orderId: undefined } : command(part)
    if (!scope || (!implicit && !scope.orderId)) continue
    const other = parts[1 - i]
    if (other === '订单别动' && scope.orderId && scope.operation === 'order.refund') return scope
    const id = /SC\d{8}/i.exec(other)?.[0].toUpperCase()
    const subject = other.replace(/(?:订单)?SC\d{8}的?/i, '')
    const named = /(退款|取消订单|撤单)的?(?=(?:手续费|费用|扣款|扣费)?(?:授权|申请))/.exec(subject)
    const kept = operation(named?.[1])
    const distinct = kept && scope.operation && kept !== scope.operation
    if (!distinct && !(id && scope.orderId && id !== scope.orderId)) continue
    const predicate = subject.replace(
      /(?:(?:退款|取消订单|撤单)的?)?(?:手续费|费用|扣费|扣款)?(?:授权|申请)/,
      '',
    )
    if (
      !/^(?:请|我)?(?:保留|保持不变|别动|不动|不要动|继续办(?:理)?|(?:不要|别|请勿)(?:取消|撤回?|撤销))$/.test(
        predicate,
      ) &&
      !(id && /^(?:退款|撤单|取消订单)申请是否撤回了[?]$/.test(subject))
    )
      continue
    if (scope.orderId) return scope
    // The retained ID constrains live resolution, never authorizes a
    // different order or serves as an explicit historical target.
    if (id && distinct) return { operation: scope.operation, retainedOrderId: id }
  }
}

// Called only for a candidate. Extra words (especially negation,
// questions and a second order) must not disappear during parsing.
export function revokedFee(text: string): Scope | undefined {
  const raw = text.trim().normalize('NFKC')
  if (raw.length > 256 || /[a-z0-9][\s,、。]+[a-z0-9]/i.test(raw)) return
  const input = raw
    .replace(/\s+/g, '')
    .replace(/[。!.]$/, '')
    .replace(/[,。;]?谢谢(?:你们?)?$/, '')
    .replace(/吧$/, '')
    .replace(/^我不是要取消订单本身,我要/, '')
  if (/[,;。]/.test(input)) {
    const pair = pairedAuthorization(input)
    if (pair) return pair
  }
  if (input.includes('?')) return
  const tail =
    /[,;](?:(?:保留|别动)(?:订单)?(SC\d{8})(?:的申请)?|(?:别|不要|不是要)取消订单(?:本身)?|记住是撤回授权,不是取消订单|保留(退款|取消订单)的申请|(?:退款|取消订单)(SC\d{8})继续办)$/i.exec(
      input,
    )
  if (tail) {
    const scope = command(input.slice(0, tail.index))
    if (
      !scope?.orderId ||
      scope.orderId === (tail[1] ?? tail[3])?.toUpperCase() ||
      (tail[2] && (!scope.operation || scope.operation === operation(tail[2])))
    )
      return
    return scope
  }
  const stop =
    /[,;](?:(退款|取消订单)(SC\d{8})(?:先别办|先不办|暂停办理|不办了|不要办理了)|先别(?:申请|办理)?(退款|取消订单))$/i.exec(
      input,
    )
  if (stop) {
    const scope = command(input.slice(0, stop.index))
    const orderId = stop[2]?.toUpperCase()
    const op = operation(stop[1] ?? stop[3])
    if (
      !scope ||
      (orderId && scope.orderId && orderId !== scope.orderId) ||
      (scope.operation && scope.operation !== op)
    )
      return
    return { orderId: orderId ?? scope.orderId, operation: op }
  }
  return command(input)
}

// “取消订单 SC… 的 X” names X, which is not necessarily the order.
// Consultations and status lookups still use their usual read paths.
// Never use such a possessive as proof of a new order mutation.
export function otherCancellationObject(text: string) {
  if (refundApplicationDecision(text)) return true
  if (!/取|\bcancel\b/i.test(text)) return false
  const match = /取消(?:订单号?)?\s*SC\d{8}\s*的\s*([^,，。;；!?！？]+)/i.exec(text)
  return !!match && !/^(?:订单(?:本身)?|本单)(?:吧|谢谢)?[.!！。]?$/.test(match[1].trim())
}
