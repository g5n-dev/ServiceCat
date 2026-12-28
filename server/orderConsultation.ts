import type { IntentRule } from '../shared.ts'
import { ruleOperation } from './orderInquiry.ts'

// A request to quote a fee or confirm eligibility can be a separate
// clause. Inspect the whole utterance before splitting it into actions.
// Keep restrictions such as "only if free" with the condition parser.
const possible =
  /[费钱扣价能可确认支持额返收手续差运行违约]|\b(?:fees?|charg(?:es?|ed)|costs?|free|doable|possible|eligible|allowed|confirm|can|could|pay|how much|submit|process|execute)\b/i
const restriction =
  /(?:必须|只有|如果|只要|仅[当限]|除非|不得|不能|(?<!要)不要|不许|(?<!收)不收|无|免)(?:有|收取?|任何|额外|没有)?(?:手续费|服务费|费用|收费|免费|钱)|(?:费|价格|报价).{0,8}(?:后|再|才|就)(?:请|申请|提交|办理|退|改|取消|执行|处理)|\b(?:without|no|only if|unless|provided|as long as|if)\b.{0,30}\b(?:free|fees?|charges?|costs?)\b/i
const fee =
  /(?:先把|核对|报一下|确定|收不收|要不要|是不是|是否|会不会|需不需要|有没有|用不用|能否|需要|有无|多少|查(?:询|一下|下)?|问(?:下|一下)?|算(?:下|一下)?|确认(?:下|一下)?|告诉我|了解|看看?|核实|报价).{0,10}(?:费|扣钱|收钱|花钱|价格|多少钱|几块钱|差价|金额|违约金)|(?:违约金|运费|加钱|扣款|差价|金额|原价|手续[费費]|服务费|费用|收费|扣费|额外费|改址费|取消费|退款费|免费|扣钱|收钱|花钱|要钱|价格|报价).{0,14}(?:不(?:[?？!。！，, ]|$)|多少|怎么算|怎么收|怎么扣|几[元块]|吗|么|呢|如何|标准|[?？])|先报(?:个|一下)?价|怎么收费|(?:能|会|要|是不是|大概).{0,6}(?:扣|返|退).{0,8}(?:多少|几[元块]|[0-9]元|[0-9]\s*块)|多少钱|扣多少|(?:手续费|费用|收费)[。！!. ]*$/i
const feeEn =
  /\b(?:fees?|charg(?:es?|ed)|costs?|how much|pay extra)\b|\b(?:is (?:it|this|that)|would (?:it|this) be) free\b/i
const eligibility =
  /(?:需要什么手续|能否|能不能|可否|可不可以|(?:是否|是不是)(?:能|可以|支持)|能(?:取消订单|退款|退货|改地址)吗|(?:能|可以|支持)(?:办理?|改|退|退款|取消|操作|申请|执行|处理|提交)?[吗么嘛呢？?不])|\b(?:possible|doable|eligible|allowed|(?:can|could) (?:it|this|that) be (?:done|processed|arranged))\b/i
// A quote is not an authorization. Accept only a complete, affirmative
// request with its own order ID. This does not lift shipment restrictions.
export function acceptedFeeRequest(text: string, rules?: IntentRule[]): boolean {
  // An explicit switch from asking about price to a separate complete
  // imperative still needs ordinary order approval. Never infer its ID.
  if (
    /^我?不是(?:在)?(?:问|咨询)(?:手续费|费用|收费)[，,。;；] *(?:现在)?(?:请|直接|帮我|给我|申请|办理)(?:直接|帮我|给我|申请|办理)*(?:退款|退货|取消订单)\s*SC\d{8}[。！!.]?$/i.test(
      text.trim(),
    )
  )
    return true
  return confirmsFee(text, rules)
}

// Changing the subject from a price question to a command can end
// consultation, but it cannot waive an earlier explicit price limit.
export function confirmsFee(text: string, rules?: IntentRule[]): boolean {
  if (!/费|报价|fee/i.test(text)) return false
  const value = text.trim()
  if (
    /^(?:i accept the fee|the fee is fine|fees? confirmed)[.,;]\s*please (?:refund|cancel order)\s*SC\d{8}[。！!.]?$/i.test(
      value,
    )
  )
    return true
  const command =
    /[，,。;；]\s*(?:我)?(?:现在)?(?:我同意|明确|确认|请|帮我|直接|继续|立即|办理|提交|申请){0,4}(?:退款|取消订单)\s*SC\d{8}[。！!.]?$/i.exec(
      value,
    )
  if (!command) {
    // Only a complete imperative with its own ID may use a tenant's
    // configured verb. Recheck the current rule even on cached replays.
    if (!rules) return false
    const alias =
      /[，,。;；]\s*(?:现在)?(?:请|确认|帮我|直接|立即){0,3}([\u3400-\u9fff]{2,20})\s*(SC\d{8})[。！!.]?$/i.exec(
        value,
      )
    if (!alias) return false
    const matches = rules.filter((r) => r.enabled && r.keywords.some((k) => k.trim() === alias[1]))
    if (
      matches.length !== 1 ||
      /不|没|未|别|吗|么|问|谁|暂停|撤回|同意|确认|允许|审核|查询|状态|进度/.test(alias[1])
    )
      return false
    const op = ruleOperation(matches[0], rules)
    if (op !== 'order.refund' && op !== 'order.cancel') return false
    return acceptsPrice(value.slice(0, alias.index))
  }
  return acceptsPrice(value.slice(0, command.index))
}

function acceptsPrice(decision: string) {
  if (
    /^(?:我)?(?:同意|接受|认可|按|按照)(?:你(?:们)?刚才给的|你刚说的|之前的|刚才的|原)(?:报价|手续费|费用)$/.test(
      decision,
    )
  )
    return true
  const affirmative =
    /^(?:我改主意了[，,]\s*)?(?:现在)?(?:我?(?:已(?:经)?)?(?:确认同意|确认|接受|同意)(?:了)?(?:收取|按报价|刚才的|你们的|原)?(?:手续费|费用|扣费|收费|报价)|(?:刚才问的)?(?:手续费|费用)我?(?:早?已(?:经)?)?(?:确认|接受|同意|谈好)(?:过)?了?|确认费用已知|我?(?:已经?)?明确授权扣(?:手续)?费|我?(?:已经?)?不反对收费了)$/
  const resolved =
    /^(?:(?:之前的)?(?:手续费|费用)争议(?:已(?:经)?)?解决了|(?:不再有|没有)(?:手续费|费用)争议)$/
  const prior = decision.split(/[，,。;；]\s*/)
  if (prior.length === 2 && /^(?:不存在争议|没有异议了?)$/.test(prior[1])) return affirmative.test(prior[0])
  if (prior.length === 2 && /^之前嫌(?:手续费|费用)太(?:高|贵)$/.test(prior[0]))
    return /^(?:不过|但)?我?现在(?:同意|接受)了$/.test(prior[1])
  return affirmative.test(decision) || resolved.test(decision)
}

export function consultationKind(text: string): 'fee' | 'eligibility' | 'confirm' | undefined {
  if (!possible.test(text)) return
  if (acceptedFeeRequest(text)) return
  // Match ASR pauses within Chinese words, never inside an identifier.
  const value = text
    .normalize('NFKC')
    .trim()
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '')
  // The price of an identified purchase is a separate topic. It says
  // nothing about a pending change or the fee to perform that change.
  if (/^(?:请问)?订单(?:号)?\s*SC\d{8}\s*(?:的价格是?|一共)?多少钱[?。! ]*$/i.test(value)) return
  if (restriction.test(value)) return
  if (
    fee.test(value) ||
    /(?:手续费|服务费)[,。:; (]/.test(value) ||
    feeEn.test(value) ||
    /(?:确认|接受|同意)(?:了)?(?:手续)?费|(?:手续)?费(?:用)?(?:我)?(?:已|还没|未|没有|不)?确认/.test(value)
  )
    return 'fee'
  if (
    /(?:先|等我先)(?:核实|确认|核对)(?:一下|下)?(?:吧|再说)?(?:[.!。,;； ]|$)|\b(?:confirm(?: the amount)? first|do not (?:submit|process|execute) yet)\b/i.test(
      value,
    )
  )
    return 'confirm'
  if (
    eligibility.test(value) ||
    (/(?:行[吗么嘛呢？?不])/.test(value) && /订单|退款|退货|取消|改址|地址|返款|SC\d/i.test(value))
  )
    return 'eligibility'
}
