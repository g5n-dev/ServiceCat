import { orderReference, explicitQuery } from './orderReference.ts'
import { preventResubmission } from './submissionScope.ts'
import type { Intent } from '../shared.ts'

type Operation = NonNullable<Intent['inquiryFor']>
type Resolve = (text: string) => Set<Operation>

// Most short follow-ups only replace a place or membership. Keep the
// prefilter independent of rule names and avoid normalizing every quote.
export const decisionCue =
  /[贵议谈协撤停终限谁擅最定认只必元块付等批免封超<>≤≥¥$]|\b(?:who|did|has|have|was|when|why|limit|maximum|under|over|dispute|expensive)\b/i

// Neither an approval record nor a successful refund proves who gave
// consent. Do not answer these questions with the order's outcome.
export function asksWhoAuthorized(text: string) {
  return /(?:谁|什么时候|何时|有没有|是否|是不是|凭什么|未经|擅自|经过我|怎么能算).{0,30}(?:授权|同意|确认|批准|允许|准许|提交|申请)|(?:我|本人)(?:有|已|曾经|真的)?(?:授权|同意|确认|批准|允许)(?:过|了|的)?.{0,30}(?:吗|么|没有|[?])|(?:经过|得到|征得)(?:我|本人)(?:的)?(?:同意|允许|授权)|\b(?:who|did i|have i|when did i|was i)\b.{0,28}\b(?:request(?:ed)?|authori[sz](?:ed?)?|approv(?:ed?)?|agree[d]?|submit(?:ted)?|consent(?:ed)?)\b/.test(
    text,
  )
}

const pricing =
  /费用|手续费|服务费|收费|扣费|扣钱|扣款|收钱|交钱|付钱|付费|免费|运费|报价|太贵|元|块|[¥$]|\b(?:fees?|costs?|charges?)\b/
const objection =
  /太贵|太高|不合理|异议|争议|协商|还(?:在|没(?:有)?)谈|未谈|不愿意|(?:愿意|愿|只能)(?:付|支付|承担)|(?:没(?:有)?|未|不)(?:先|曾|说|明确|正式|经我)?(?:同意|确认|许可|答应|接受|认同|授权|确定|定下来|定|谈妥)|不(?:准|许|得|能)(?:再|额外)?(?:收|扣)|拒绝|等我(?:来|再)?(?:同意|确认)|\b(?:dispute|too expensive|not agreed)\b/
const ceiling =
  /(?:只|仅)(?:能)?(?:接受|同意|愿意|允许|肯|付|支付)|(?:最多|至多|上限|封顶|最高|低于|高于|不超|超过|高过|以上|必须是?|以内|不得多于|[<>≤≥]).{0,8}(?:[零一二两三四五六七八九十百千万\d]|免|[¥$])|(?:元|块钱?)(?:以内|以上|以下|封顶)|只(?:愿|能|收|付)|必须先同意|只要.{0,6}不收费|\b(?:at most|maximum|under|over|limit|up to|less than|no more than)\b/
const halt =
  /撤回|撤销|终止|暂停|取消(?:我的?|这笔|原来)?(?:退款|退货|改址)申请|(?:不(?:要|再|允许|用|准|必)?|别)(?:再|继续)?(?:办|申请|提交|执行|退款|退货|取消订单|改址|修改地址)|超过就撤回/
// A challenge to the fee or to a past decision is never itself
// authority to revoke an application. Include the object of the verb.
const keep =
  /不要撤|别撤|不撤|不想撤|不取消|不要取消(?:退款|退货|改址)申请|保留|没(?:有)?(?:说|要|要求)|不是(?:说|要|想)|不代表|并非|别误会|不等于|暂不撤|是否|怎么|为什么|[吗么?]|能不能|能否|(?<!才)可以|可否|如果我|不办(?:理)?的话|假如|想了解|询问|有没有|谁|需要撤|不意味|(?:不(?:同意|允许|希望|会|愿意|想)|拒绝|反对|禁止).{0,8}(?:撤|取消|暂停|终止)|(?:商家|客服|系统|你们|被).{0,10}(?:撤销|撤回|取消|不办)/
const feeObject =
  /(?:投诉|申诉|异议|争议|扣费授权)|(?:撤回|撤销|终止|暂停).{0,48}(?:手续|服务|扣|收)费|(?:撤回|撤销).{0,48}的费用/

// Bind a hold to one self-contained request, or to the immediately
// adjacent named subject of a detached "不办了". IDs in reads never
// identify the order to stop. Never combine IDs across unbounded clauses.
function stoppedRequest(parts: string[], resolve: Resolve) {
  const affected = parts.filter((c) => halt.test(c))
  if (affected.length !== 1) return
  let clause = affected[0]
  if (keep.test(clause) || feeObject.test(clause) || explicitQuery.test(clause)) return
  // Action matching deliberately ignores negated verbs. Here the
  // negation is the stop itself and its object must still be identified.
  let ops = resolve(clause.replace(/(?:不要|别)(?:继续|再)?执行/, ''))
  if (
    !ops.size &&
    /^(?:(?:要|有|收)?(?:手续费|扣费|收费|费用)(?:的话)?)?(?:我|就|先|暂时|还是|超过|那){0,4}(?:不办(?:理)?|不要办|别办|暂停|撤回(?:申请)?|终止)(?:了|吧)?$/.test(
      clause,
    )
  ) {
    const at = parts.indexOf(clause)
    const topics = parts.filter((c, i) => Math.abs(i - at) === 1 && !explicitQuery.test(c) && resolve(c).size)
    if (topics.length !== 1 || keep.test(topics[0])) return
    clause = topics[0]
    ops = resolve(clause)
  }
  const { ids, ambiguous } = feeReference(clause)
  if (ops.size !== 1 || ambiguous || ids.length !== 1) return
  return { operation: [...ops][0], orderId: ids[0] }
}

// Remove only an explicitly denominated fee before identifying an
// order. Never remove a suffix of an order ID, bare digits or a refund
// amount. A reference in a lookup lives in its own clause.
function feeReference(value: string) {
  return orderReference(
    value.replace(
      /(?<![a-z0-9._-])(?:\d{1,7}(?:\.\d{1,2})?|[零一二两三四五六七八九十百千]{1,7})\s*(?:元|块钱?)(?![a-z0-9])/gi,
      ' ',
    ),
  )
}
const waive = /(?:必须|务必|只有|只要|仅限)(?:免费|免(?:手续|服务)费|没有手续费)(?:才|就|[,.。!]|$)/
const additional =
  /发货|寄出|出库|发走|送达|收货(?!地址)|库存|破损|到[账帐]|明天|工作日|小时|天后|延迟|超时|赔偿|全额|签收|原路退回|\b(?:shipped|dispatch|tomorrow|damaged|received)\b/i

export function feeDispute(text: string, split: RegExp, resolve: Resolve) {
  if (!pricing.test(text) || (/(?:总价|总额|订单金额|报价)/.test(text) && !/费|扣/.test(text))) return
  const stop = halt.test(text)
  const compound = additional.test(text) && /免(?:手续|服务)费|免费|不收费/.test(text)
  const disputed =
    compound ||
    objection.test(text) ||
    ceiling.test(text) ||
    /(?:扣费|收费|手续费).{0,8}(?:就算了|就不用了)|(?:只要|只有)(?:没有?|免|不收)|不(?:收|扣)(?:费|钱)才/.test(
      text,
    )
  if (!disputed && !stop) return
  // A bare "必须免费" still amends the preceding application in
  // the general condition handler. A named request owns its fee guard.
  const free = waive.test(text)
  if (!stop && free && !resolve(text).size) return
  if (
    !disputed &&
    /(?:手续费|费用|收费)(?:是?多少|怎么收|如何算)/.test(text) &&
    !orderReference(text).ids.length
  )
    return
  // A general hypothetical about withdrawal costs can still be answered
  // from policy. It names no concrete order to withdraw.
  if (
    !disputed &&
    /^(?:如果|假如|假设)我?(?:想|要)?撤[回销]/.test(text) &&
    /费.{0,8}[吗么?]/.test(text) &&
    !orderReference(text).ids.length
  )
    return
  // "取消退款申请" names a refund, even when a cancellation rule
  // also advertises the bare keyword "取消".
  const parts = text
    .replace(/取消(?:我的?|这笔|原来)?(退款|退货|改址)申请/g, '撤回$1申请')
    .split(split)
    .map((c) => c.trim())
    .filter(Boolean)
  // The second clause can be the question about the first. A price
  // enquiry must not cancel a pending application after an AI handoff.
  const hypothetical = /(?:如果|假如|假设|要是|倘若|若).{0,60}(?:撤回|撤销|取消)/.test(text)
  const asksCost =
    /^(?:请问)?(?:撤回|撤销).{1,60}(?:的话|后|,|。)\s*(?:会|要|需|是否|有|还|收|扣|多少).{0,16}(?:费|钱).{0,12}(?:吗|么|\?|多少|怎么算|怎么收)/.test(
      text,
    )
  const target =
    stop &&
    !hypothetical &&
    !asksCost &&
    !preventResubmission(text) &&
    !/(?:保留|别动申请)/.test(text) &&
    !text.split(/[,。;!、]/).some((c) => halt.test(c) && keep.test(c))
      ? stoppedRequest(parts, resolve)
      : undefined
  const subject = parts.filter((c) => !explicitQuery.test(c)).join(',')
  const ops = resolve(subject)
  const { ids, ambiguous } = feeReference(subject)
  const binding = ops.size === 1 ? [...ops][0] : undefined
  const prerequisite =
    (ceiling.test(subject) || free || compound || stop) &&
    !keep.test(subject) &&
    !preventResubmission(text) &&
    !/[?？]|多少钱|有没有|多少|如何|询价|保留/.test(subject)
  const operation = ops.size === 1 && ids.length === 1 && !ambiguous ? [...ops][0] : undefined
  const name =
    operation === 'order.refund' ? '退款' : operation === 'order.cancel' ? '取消订单' : '修改收货地址'
  const label = operation ? '订单 ' + ids[0] + ' 申请' + name + '的' : '这项业务的'
  const next =
    operation && operation !== 'order.address' && /^SC\d{8}$/.test(ids[0])
      ? '如已接受费用，可重新说明“费用已确认，请' + name + ' ' + ids[0] + '”。'
      : '确认后，请重新说明操作、完整订单号和适用条件。'
  return {
    target,
    ...(prerequisite && !target && operation && !stop && { target: { operation, orderId: ids[0] } }),
    // The single unnumbered answer may narrow only the immediately
    // preceding proposal. Never borrow an ID from a separate read.
    focusedHold:
      prerequisite &&
      !ambiguous &&
      !ids.length &&
      !explicitQuery.test(text) &&
      !ops.size &&
      !orderReference(text).ids.length &&
      /(?:就先?不办|才办|就撤回申请|暂停办理|就不要办理|最多|上限|封顶)/.test(text),
    unnumbered: !ambiguous && !ids.length && !explicitQuery.test(text) ? binding : undefined,
    combined: additional.test(subject),
    feeFor: operation ? { operation, orderId: ids[0] } : undefined,
    message: additional.test(subject)
      ? label + '费用及其他条件尚未核实，本次未提交变更。请转人工核实全部条件。'
      : free
        ? '无法核实这项费用条件，未提交变更。请转人工核实是否可以免收费用。'
        : label + '费用条件尚未核实，本次未提交新的变更。' + next + '如有异议，可转人工核实。',
  }
}
