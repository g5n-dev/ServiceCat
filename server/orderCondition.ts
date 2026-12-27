import { explicitReapplication } from './orderInquiry.ts'
import type { Capability, Intent } from '../shared.ts'
import { isWrite } from '../capabilityRules.ts'
import { isOrderWrite } from './orderWritePolicy.ts'

// A customer's constraint is a precondition for execution. It is never
// evidence that an order actually has this state. Unknown constraints
// must not disappear when the planner extracts a positive action clause.
export type ShippingCondition = 'not_shipped' | 'shipped'
export const unsupportedCondition = '无法核实这项条件，未提交变更。请说明完整订单号及发货条件，或转人工核实。'
export const externalCondition = '此连接器无法核实订单的发货条件，未提交变更。请转人工核实。'
export const conditionChanged = '订单条件与原请求不一致，未执行变更。请核实后重新发起请求。'

// Only a complete, standalone request supersedes a withdrawn condition.
// A clause extracted from a question must never confer this permission.
export function unconditionalRequest(text: string) {
  return /^(?:(?:我确认|请|明确|申请|我要)?无条件(?:申请|办理)?(?:退款|取消订单)|unconditionally (?:refund|cancel(?: order)?))\s*SC\d{8}[。！!.]?$/i.test(
    text.trim(),
  )
}

// Match the whole predicate across language boundaries. Looking for
// "shipped" alone after "还没" reverses the customer's condition.
const notShipped =
  /(?:尚未|还未|还没(?:有)?|并未|未|没(?:有)?)\s*(?:被)?(?:发货|寄出|发出|出库|发走|发了|发(?=[，。；,;\s就再的才时]|$)|(?:shipped|dispatched|sent)\b)|\bunshipped\b|\b(?:not|never|hasn['’]?t|isn['’]?t|wasn['’]?t|haven['’]?t|didn['’]?t)\b\s*(?:(?:been|yet|already|ever|actually)\s+){0,3}(?:(?:shipped|dispatched|sent)\b|发货|寄出|发出|出库)/i
const shipped =
  /(?:已(?:经)?|确认|确实|已经被)(?:发货|寄出|发出|出库|发走)|(?:发货|寄出|发出|出库|发走)(?:了|后|才|就|时|以后|之后|的话)|\b(?:shipped|dispatched|sent)\b/i
const explicit =
  /如果|假如|假设|(?<!主)要是|倘若|若|只有|只要|仅限|只限|仅当|只在|仅在|前提|除非|否则|的话(?!题|语|术|筒)|(?<!刚)才(?:能|可以)?(?:请|帮|给|退|取消|申请|改|办|执行)|\b(?:if|unless|provided|as long as|after|once|when|until)\b/i
// Relative deadlines and price gates can be expressed without an "if".
// Require some temporal or comparative syntax so that, for example,
// "收货地址" and a separate shipping-fee enquiry are not predicates.
const deferred =
  /(?:[零一二三四五六七八九十百两半数几\d]{1,6}\s{0,4}个?\s{0,4}(?:分钟|小时|天|日|周|月|星期)(?:之?后|以后|内|前|再|才)|(?:周|星期|礼拜)[一二三四五六日天]|下(?:个月|星期|月)|今晚|明早|明晚|到时候|晚些时候|下次).{0,16}(?:再|才|请|就|退款|取消|改|办理)|(?:退款|取消|改地址)(?:之?前|先别|先不要|先不办|暂缓)|(?:先别|先不要|先不|暂缓|暂不)(?:操作|执行|办理|处理)|\b(?:next (?:week|month)|in \d+ (?:hours?|days?|minutes?)|before (?:i|we|my|you))\b/i
const contingent =
  /(?:高于|低于|大于|小于|不到|超过|满\s*\d|[<>≥≤]|金额|总价|报价|费用|收费|手续费|运费|扣钱|差价|押金|原路退回|全额退|延误|延迟|晚到|有破损|没有?收到|没有?送到|预计时间).{0,18}(?:(?<!售)后|就|才|再|的?话)|(?:先|等).{0,8}(?:报价|费用|收费|运费|手续费|同意|通知|答复).{0,6}(?:再|后|才)/
// A short restriction can be the entire next utterance, or can follow
// the verb without another explicit "if". Avoid treating a plain urgent
// request ("必须退款") as a price or shipment constraint.
const restriction =
  /(?:必须|务必|需要|要求)(?:是|在|确保|保证)?(?:免费|免运费|免手续费|能全额|不收|没有?|无费|无手|有货|到[账帐])|(?:不得|不能|不可|不许|不要|别|不应)(?:有|收取?|扣除?|产生|支付|包含|涉及)?(?:任何|额外)?(?:的)?(?:费用|手续费|运费|钱|服务费|扣费|收费)|先(?:告诉我|核实|确认|说明|看下|看一下|报).{0,8}(?:费用|金额|运费|价格|报价|手续费)|(?:先|暂时|暂且)?(?:暂停|暂缓|缓一缓|别急|别着急)(?:执行|处理|操作|办理|申请|退款|取消|变更|一下|[。，,！!]|$)|\b(?:only before shipment|no (?:additional |extra )?(?:fees?|charges?|costs?)|without (?:any )?(?:fees?|charges?)|hold off|wait for (?:me|my))\b/i
const unsupported =
  /除非|否则|等(?:我|客户|本人|收到|确认|通知|到|明天|过|下|一会)|(?:确认|同意|通知|收到|签收|到货|收货|审核|核实)(?:了)?(?:之后|以后|后|再|才)|(?:明天|后天|晚上|下周|稍后|晚点|过会|以后|到时).{0,10}(?:再|才|退款|取消|改地址)|(?:延误|延迟|超时|逾期|异常|丢件|没收到|未收到|没到|未到|没有收到|没送到|未送达|没送达|没签收|不满意|有问题|不行|没货|缺货|免运费|免手续费|不收(?:手续)?费|免费|没有手续费|无手续费|没手续费|失败|成功)(?:了)?(?:再|才|的?话|就|[,，])|\b(?:unless|wait for|until|tomorrow|later|after (?:i|my|we|you)|once (?:i|we|you))\b/i
const otherPredicate =
  /金额|价格|总价|高于|低于|大于|小于|超过|小于等于|满\s*\d|手续?费|收费|费用|运费|免费|包邮|优惠|赔偿|赔付|延误|延迟|超时|逾期|异常|破损|库存|签收|收货(?!地址)|收到|送到|送达|到货|丢件|我确认|今天|明天|后天|之前|以内|小时|分钟|[<>≥≤]|\b(?:fee|free|cost|price|amount|total|above|over|under|before|late|lost|delayed|received|arrived|today|tomorrow)\b/i

// Most inputs have no condition. Use a single negative scan built from
// the actual recognizers so adding a predicate cannot bypass this check.
const englishLimit =
  /\b(?:^only[.?!]*$|only before|before (?:shipment|dispatch|shipping|processing|(?:my |the )?refund)|(?:without|no|not be)(?: (?:an?|any|additional|extra|processing|refund|service)){0,5} (?:fees?|charges?|costs?)|free of charge|not cost|on hold|hold on|please wait|stop processing|not yet[.?!]*$|wait until|hold (?:it|this|my|the) request)\b/i
const possible = new RegExp(
  [notShipped, shipped, explicit, deferred, contingent, restriction, unsupported, englishLimit]
    .map((r) => r.source)
    .join('|'),
  'i',
)

export function orderCondition(text: string): ShippingCondition | 'unsupported' | undefined {
  if (!text || !possible.test(text) || explicitReapplication(text)) return
  if (
    restriction.test(text) ||
    unsupported.test(text) ||
    deferred.test(text) ||
    contingent.test(text) ||
    englishLimit.test(text)
  )
    return 'unsupported'
  const required = explicit.test(text)
  const negative = notShipped.exec(text)
  // Do not also match "shipped" inside "not shipped" or "发货了" in "没发货了".
  const rest = negative
    ? text.slice(0, negative.index) + ' ' + text.slice(negative.index + negative[0].length)
    : text
  const positive =
    shipped.test(rest) ||
    (required && /(?:如果|假如|只要|仅当|若|要是)\s*(?:订单)?\s*(?:发货|寄出|出库)/.test(rest))
  if (negative && positive) return 'unsupported'
  if (required && !negative && !positive) return 'unsupported'
  // The single predicate in a plan cannot encode a conjunction or an
  // alternative. In particular, never retain just its shipping half.
  if (negative || positive) {
    if (/且|同时满足|还要|或者|或是|并满足|\b(?:and|or)\s+(?!please |refund|cancel)/i.test(rest))
      return 'unsupported'
    if (otherPredicate.test(rest) && (required || /就|再|后|先|时/.test(rest))) return 'unsupported'
  }
  if (negative) return 'not_shipped'
  if (positive) return 'shipped'
}

export function orderMutation(intent: Intent, cap: Capability) {
  if (isOrderWrite(cap.id)) return true
  if (cap.kind === 'builtin') return false
  // A custom rule name need not contain the word "refund". Match the
  // operation itself, including a write reached through a fixed DSL node.
  if (cap.kind === 'http' && cap.method === 'GET')
    return isWrite(cap.id) || (isOrderWrite(intent.type) && cap.id === intent.capabilityId)
  return true
}

export function conditionError(intent: Intent, cap: Capability, parsed: ReturnType<typeof orderCondition>) {
  if (!orderMutation(intent, cap)) return
  const required = intent.entities.shipping_status
  if (parsed === 'unsupported') return unsupportedCondition
  if (
    (parsed && required !== parsed) ||
    (required !== undefined && !['not_shipped', 'shipped'].includes(required))
  )
    return conditionChanged
  if (required && cap.kind !== 'builtin') return externalCondition
}

export function checkShipment(required: unknown, status: string) {
  return (
    required === undefined ||
    (required === 'shipped' && status === '已发货') ||
    (required === 'not_shipped' && status === '未发货')
  )
}
