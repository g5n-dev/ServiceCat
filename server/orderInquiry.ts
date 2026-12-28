import type { Intent, IntentRule, Task } from '../shared.ts'
import { isOrderWrite, namedOrderOperation } from './orderWritePolicy.ts'

type Operation = NonNullable<Task['orderOperation']>

// These expressions describe the result of a prior action. They intentionally
// leave imperatives ("please refund", "请帮我处理退款") to the planner. Keep
// the match inside a single clause so a shipment question cannot authorize
// or suppress a different operation in a neighbouring clause.
const resultZh =
  /(?:还(?:有|生)效|还算(?:数|不算)?[吗么呢]|还作数|撤回了[吗么没]|进度|进展|结果|到哪一步|到哪里了|有消息|确认一下状态|怎么样了|处理得怎样|处理情况|处理完|成功|到[账帐]|已提交|已申请|还没到|多久能好|是否好了|(?:申请|办理|审核|审批|处理|受理|提交|退款)的?状态|的状态(?:[吗呢呀啊？?，,。\s]|$)|(?:正在|还在|仍在)?(?:审核|审批|受理|处理)中|(?:之前|已经|刚才|上次|先前|早就)(?:已)?(?:申请|提交|办理|要求)了?|(?:有没有|是否(?:已(?:经)?)?)(?:办|处理|提交|执行|通过|退|更新|修改|受理|收到|批准|审核|审批|申请|生效|取消|改到|改成|改好|变更)|已(?:经)?(?:退了|操作|处理|执行|办理|受理|审批|通过|退回|更新|修改)|(?:申请|操作|提交|执行|审核|审批|受理|通过|完成|处理|办理?|批|批下来|收到|生效|受理|确认|结束|发起|失败|批准|回复|取消|更新|修改|改好|退好?|退回)(?:过|好|完)?(?:了[吗么没嘛吧]|没(?:有)?(?=[呢啊吗嘛？?，。\s]|$)|了[?？])|能(?:再|重新)申请.{0,15}吗)/
// Delay, progress, prior submission and receipt are questions about an
// existing request, even if dictation omits the question mark.
const progress =
  /(?:申请|提交|发起|办理|提)(?:过|了)(?:的|我|订单|改|退|取消|地址)|有(?:过)?(?:退款|改址|撤单|取消)申请|(?:退款|取消|改址|地址)(?:申请)?记录|还没(?:有)?(?:批|处理|通过|受理|生效|办完)|还(?:要|需)?等(?:几|多)|(?:要|得)几天|(?:审核|审批|申请|处理|办理|退款)(?:现在)?到(?:谁|哪)|(?:什么|啥)情况|(?:何时|什么时候|多久)(?:能|会|才)?(?:到|好|批|完|退)|(?:可以|能)查(?:询)?吗|(?:有|我)(?:申请过|提过|提交过)/
const resultEn =
  /\b(?:status|progress|processed|refunded|i requested|already asked for|can you see|under review|pending|approved|accepted|issued|completed|complete(?=\s*[?.!]|$)|rejected|successful|succeeded|denied|received|submitted|done|gone through|went through|go through|already requested|any (?:news|updates?)|what happened|what about|when will|arrived yet|please confirm (?:my|the|our|this|that))\b|\b(?:has|have|did|was|were|is|are)\s+(?:you|they|it|order|my|the|that|this|a|an|our|there|i)\b/i
const subject =
  /退款|退货|取消|撤单|退单|改址|改地址|修改地址|收货地址|地址改|钱退|\b(?:refund(?:ed)?|return|cancel(?:lation|led|ed)?|address)\b/i
const clause = /[,，。;；!?！？]|(?:同时|顺便|以及|还有(?!效))/
const otherSubject =
  /订单状态|物流|发货|快递|包裹|配送|保修|运费|查订单|\b(?:package|delivery|shipping|shipped)\b/i
const bareStatus =
  /^(?:请问[，,]?\s*)?(?:退款|退货|取消订单|修改地址|改地址)\s*(?:单号|订单号?)?\s*[a-z]{0,8}\d{3,24}\s*[?？]$/i
export function asksForOutcome(text: string, rule?: IntentRule) {
  if (bareStatus.test(text.trim())) return true
  if (
    /(?:查(?:询|看)?|核实|确认|了解|看看?|想问)(?:一下|下)?(?:我的?)?(?:第[零〇一二两三四五六七八九十百千0-9０-９]+[次笔个项]|最早|最初|最新|最后一笔|首笔|上次|之前)(?:的)?(?:退款|退货|取消申请|改址|撤单|改地址)/.test(
      text,
    )
  )
    return true
  if (
    /(?:查|查询|查看|看看|看下|查下|查一查|核实|(?:只)?想看)(?:看|一下|下)?(?:我|我的|这笔|本次|之前|刚才|上次|的|申请的|提交的|订单号?|[a-z]{0,8}\d{3,24}|\s){0,7}(?:退款|退货|撤单|取消申请|改址|改地址申请)(?!条件|规则|政策|流程)|\b(?:check|track|look up) (?:on )?(?:(?:my|the|our|this|that) )?(?:refund|cancellation|address change)\b/i.test(
      text,
    )
  )
    return true
  // When the address is spoken between "改到" and "了吗", the question
  // belongs to the change, not to a second destination.
  if (
    /(?:改|换|修改|更新|变更)(?:成|为|到)?(?:收货)?地址|(?:收货)?地址(?:修改|更新|改|换)/.test(text) &&
    /(?:了[吗么没嘛吧]|了没有|有没有改好|改好了没|生效了吗)\s*[?？。.！!]*$/.test(text.trim())
  )
    return true
  if (!resultZh.test(text) && !progress.test(text) && !resultEn.test(text)) return false
  const parts = text
    .split(clause)
    .map((v) => v.trim())
    .filter(Boolean)
  const namesOperation = (part: string) => {
    if (subject.test(part)) return true
    const lower = part.toLowerCase()
    return rule?.keywords.some((word) => word.trim() && lower.includes(word.trim().toLowerCase()))
  }
  for (const [i, part] of parts.entries()) {
    if (/到[账帐](?:再|才|后|就)/.test(part)) continue
    if (!resultZh.test(part) && !progress.test(part) && !resultEn.test(part)) continue
    if (namesOperation(part)) return true
    // Dictation and punctuation can separate the subject, its ID and
    // the question. A delivery enquiry belongs to its own clause.
    if (otherSubject.test(part) || /^(?:请|麻烦|帮我|给我|我刚才问|please (?:complete|submit))/i.test(part))
      continue
    if (
      parts.length > 1 &&
      parts.length <= 16 &&
      !/\d/.test(part) &&
      [parts[i - 1], parts[i + 1], parts[i - 2], parts[i + 2]].some((v) => v && namesOperation(v))
    )
      return true
  }
  return false
}

// An explicit new application may mention a previous failure as context.
// The trailing clause must stand alone, with no unresolved condition.
export function explicitReapplication(text: string) {
  return /^(?:我?(?:刚才|上次|之前))?(退款|退货|办理返款|取消订单|改地址)(?:上次|之前)?(?:没(?:有)?成功|失败了?|未执行)[，,。；;]\s*(?:麻烦|请|请帮我|帮我|我确认)?(?:重新|再次|再)(?:申请|提交|办理)?(?:一次)?\1\s*(?:订单号?\s*)?[A-Za-z]{0,8}\d{3,24}[。!.！]?$/i.test(
    text.trim(),
  )
}

// A provider's private keyword and its standard application rule can refer
// to the same operation. Do not infer an operation from the first read node.
export function ruleOperation(
  rule: Pick<Intent, 'type' | 'capabilityId'>,
  rules: IntentRule[],
): Operation | undefined {
  if (isOrderWrite(rule.type)) return rule.type as Operation
  if (!rule.capabilityId || /^(?:order|logistics|knowledge|human)\./.test(rule.type)) return
  if (isOrderWrite(rule.capabilityId)) return rule.capabilityId as Operation
  const named = namedOrderOperation(rule.capabilityId)
  if (named) return named
  const linked = rules.find((r) => r.enabled && r.capabilityId === rule.capabilityId && isOrderWrite(r.type))
  if (linked) return linked.type as Operation
}

// Some result words have no write keyword (e.g. "refunded", "撤单").
// This vocabulary can only select a read, never supply a write capability.
export function resultOperation(text: string): Operation | undefined {
  if (
    !/退款|退货|钱退|改址|改地址|地址改|收货地址|撤单|退单|取消|\b(?:refund(?:ed)?|cancell?ed|cancellation|address)\b/i.test(
      text,
    ) ||
    !asksForOutcome(text) ||
    explicitReapplication(text)
  )
    return
  if (/退款|退货|钱退|\brefund(?:ed)?\b/i.test(text)) return 'order.refund'
  if (/改址|改地址|地址改|收货地址|\baddress\b/i.test(text)) return 'order.address'
  return 'order.cancel'
}
