import type { State } from '../shared.ts'
import { ruleOperation } from './orderInquiry.ts'
import { orderMutation } from './orderCondition.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import type { Plan } from './intentPlan.ts'

export const unverifiedOrderReply = '本次未执行订单变更，请核实订单号和办理条件。'
export const unverifiedQueryReply = '本次未查询订单状态，请核实订单号或转人工查询。'
export const missingPriorRequest = '当前会话缺少可续办的对应申请，请一起说明完整订单号、操作和条件。'
const verifiedTemplateOnly = '回复模板包含无法核实的办理结果，改用实际执行回执。'
const verifiedTransferOnly = '转人工节点包含无法核实的订单结果，改用转接确认。'

const result = /\{\{\s*result\s*\}\}/
const orderId = /\{\{\s*orderId\s*\}\}/g
const actionContext = (id: unknown) => typeof id === 'string' && /^(?:order|logistics)\./.test(id)

// Validate complete phrases, never a "safe" prefix. Normalization applies
// only to the check. Operators keep the exact spacing and punctuation of
// their accepted wording. An unknown phrase cannot supply a business fact.
const courtesy =
  /^(?:好的|您好|你好|(?:谢谢|感谢)(?:您|你)?的?(?:耐心等待|等待|理解与支持|理解|支持)?|hello|hi|(?:thank you|thanks)(?: for (?:waiting|your (?:patience|understanding)))?)$/i
const followUp =
  /^(?:如需退款[,，]请先确认发货条件|(?:如(?:果)?(?:需(?:要)?(?:其他|更多)?帮助|有(?:其他)?(?:问题|疑问)|退款(?:尚未|未)到账))[,，]?\s*(?:请|欢迎)(?:随时)?联系(?:我们|人工(?:客服)?|客服)|(?:please contact us|(?:please )?let us know) if you (?:need (?:any )?(?:(?:more|further) )?(?:assistance|help)|have any questions))$/i
const request =
  /^(?:请(?:您)?(?:先)?(?:提供|确认|核对|核实|明确|说明|补充)(?:您?的|需要?查询的|要查询的|是否|仅限|未发货|订单号?|完整|单号|退款|收货|地址|发货|办理|申请|条件|和|与|及){1,12}(?:后重试|[,，]以便查询)?|请(?:转|联系)人工(?:客服)?(?:核实|查询)?|请稍候|没有收到对应发货条件[,，]请确认后再申请|(?:could you )?(?:please )?(?:confirm|provide|check) (?:(?:your|the|a) )?(?:(?:full|valid|complete) )?(?:order (?:id|number)|shipping (?:condition|status))(?: first| before applying for a refund)?|which order would you like to check)$/i
const transfer =
  /^(?:(?:现在|正在|已|将)?(?:为您)?(?:转接|转交|接入)人工(?:客服|服务)?|将由同事继续接待|connecting you to (?:an agent|a representative))$/i
const verified =
  /^(?:(?:(?:我们)?已(?:为您)?(?:核对|核验|核实|查询)|(?:您的)?订单)\s*(?:\{\{orderId\}\})?|we checked your order|order \{\{orderId\}\})$/i
const heading =
  /^(?:(?:(?:我们)?(?:已)?(?:为您)?(?:查到|查询到)(?:的|以下)?|以下是|这是)?(?:您的)?(?:订单\s*(?:\{\{orderId\}\}\s*的?)?)?(?:信息|详情|查询结果|核实结果|办理结果|处理结果|结果|当前状态|状态)(?:如下|为|是)?|(?:(?:here (?:is|are)|this is) )?(?:(?:your|the) )?(?:(?:latest|current) )?(?:order (?:details|status|information)|result|results)(?: is as follows)?)$/i
const specific =
  /^(?:(?:以下是|这是)?(?:您的)?(?:订单\s*\{\{orderId\}\}\s*的?)?(退款|取消|改址|地址修改)(?:申请|处理)?结果(?:如下|为|是)?|(?:here is )?(?:(?:your|the) )?(refund|cancellation|address change) result)$/i
const operations: Record<string, string> = {
  退款: 'order.refund',
  refund: 'order.refund',
  取消: 'order.cancel',
  cancellation: 'order.cancel',
  改址: 'order.address',
  地址修改: 'order.address',
  'address change': 'order.address',
}

// Linear even for long runs of punctuation in model output.
const punctuation = '·:：,，'
function trimLabel(phrase: string) {
  let start = 0,
    end = phrase.length
  while (start < end && punctuation.includes(phrase[start])) start++
  while (end > start && punctuation.includes(phrase[end - 1])) end--
  return phrase.slice(start, end).trim()
}

type Mode = 'direct' | 'read' | 'write' | 'transfer'
function supported(template: string, mode: Mode, operation?: string) {
  if (template === '{{result}}') return mode === 'read' || mode === 'write'
  const parts = template.split(result)
  const receipt = parts.length === 2
  if (
    parts.length > 2 ||
    (mode === 'write' && !receipt) ||
    (receipt && (mode === 'direct' || mode === 'transfer'))
  )
    return false
  let concrete = receipt
  for (const part of parts) {
    for (const phrase of part.split(/[。.!！?？；;\n]/)) {
      const literal = trimLabel(phrase.trim())
        .replace(orderId, '{{orderId}}')
        .replace(/^(?:您好|你好|好的)[,，]\s*/, '')
      if (!literal || courtesy.test(literal)) continue
      if (
        mode === 'transfer'
          ? transfer.test(literal)
          : (mode !== 'write' && request.test(literal)) ||
            (mode === 'direct' && /^未执行(?:退款|撤单|取消|订单变更)$/.test(literal))
      ) {
        concrete = true
        continue
      }
      if (!receipt) return false
      if (heading.test(literal) || verified.test(literal) || followUp.test(literal)) continue
      const match = operation && specific.exec(literal)
      if (!match || operations[(match[1] || match[2]).toLowerCase()] !== operation) return false
    }
  }
  return concrete
}

// A model without a lookup can ask for missing information only.
// Check the full reply before publishing even the first streamed token.
export function modelOrderReply(plan: Plan, text: string) {
  return plan.replyPolicy === 'guard' && !supported(text, 'direct') ? unverifiedQueryReply : text
}

// Recheck previously saved jobs on delivery, including delayed approvals.
export function useOrderReceipt(capabilityId: string, intent: unknown, template: string) {
  return (
    (actionContext(capabilityId) || actionContext(intent)) &&
    !supported(template, isOrderWrite(capabilityId) ? 'write' : 'read', capabilityId)
  )
}

export function checkOrderReply(plan: Plan, state: State) {
  const { intent, calls } = plan
  if (!plan.reply && plan.model === undefined && plan.handoff === undefined) return
  if (plan.reply === '{{result}}' && calls.length && plan.handoff === undefined) return
  const write = calls.findIndex((c) => {
    if (isOrderWrite(c.id)) return true
    if (!intent.entities.orderId) return false
    const cap = state.capabilities.find((cap) => cap.id === c.id)
    return cap && orderMutation(intent, cap)
  })
  const requested = write >= 0 || !!ruleOperation(intent, state.rules)
  if (
    !requested &&
    !actionContext(intent.type) &&
    !actionContext(intent.capabilityId) &&
    !calls.some((c) => actionContext(c.id))
  )
    return
  if (plan.handoff !== undefined) {
    // The runtime delivers a transfer instead of a direct reply. Never
    // retain an unrelated success template on a later approval receipt.
    plan.reply = undefined
    if (plan.handoff && !supported(plan.handoff, 'transfer')) {
      plan.handoff = '已转交人工客服。'
      plan.replyPolicy = 'handoff'
      plan.steps.push(verifiedTransferOnly)
    }
    return
  }
  const template = plan.reply
  if (!calls.length) {
    // A literal echo on a read-only path has no authored
    // outcome. A request for a mutation cannot use it as its receipt.
    const acknowledgment =
      !requested &&
      (template === '{{text}}' ||
        (!!intent.entities.orderId &&
          !!template &&
          /^(?:已收到\s*\{\{\s*orderId\s*\}\}\s*的查询。?|We received your inquiry about order \{\{\s*orderId\s*\}\}\.?)$/i.test(
            template.trim(),
          )))
    if (
      (requested && plan.model !== undefined) ||
      (template && !acknowledgment && !supported(template, 'direct'))
    ) {
      plan.replyPolicy = 'clarify'
      return requested ? unverifiedOrderReply : unverifiedQueryReply
    }
    if (plan.model !== undefined) {
      plan.replyPolicy = 'guard'
      plan.steps.push('未查询订单，模型仅可补问或引导转人工。')
    }
    return
  }
  if (!template || template === '{{result}}') return
  const mode = write < 0 ? 'read' : 'write'
  const operation = (id: string) => (id === plan.externalOrder?.id ? plan.externalOrder.operation : id)
  if (supported(template, mode, operation(calls.at(-1)!.id))) return
  // Only the mutation's own successful receipt may carry an operation-
  // specific label. Never attach "refund result" to a subsequent lookup.
  if (write >= 0 && write < calls.length - 1 && supported(template, mode, operation(calls[write].id))) {
    plan.replyStep = write
    return
  }
  plan.reply = undefined
  plan.replyPolicy = 'receipt'
  plan.steps.push(verifiedTemplateOnly)
}
