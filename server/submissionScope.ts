import type { IntentRule } from '../shared.ts'
import { normalizeOrderText } from './orderReference.ts'
import { ruleOperation } from './orderInquiry.ts'

// A prohibition on creating a second application must not invalidate the
// first one. A request to cancel the application is not an order cancellation.
const preventRepeat =
  /(?:不要|不用|不必|无需|别|请勿|不需要)(?:再(?:次)?(?:提交|申请|发起|办理|执行)(?:一次)?|重新|重复|再次)|(?:仅|只)(?:提交|办理|执行)一次/
const retain =
  /(?:保留|保持)(?:我)?(?:的)?(?:原来?|之前|先前|上次|刚才|最初|第一笔|那笔|这笔)|(?:原申请|原请求|刚才那笔|刚才的申请)(?:保持不变|保留|继续|照常)|(?:别|不要|不用|无需|请勿)(?:撤回|撤销|取消)(?:我)?的?(?:原来?|之前|上次|刚才)?的?(?:退款|取消订单|撤单|改址|修改(?:收货)?地址)?(?:申请|请求)/
export const asksAboutWithdrawal =
  /(?:如何|怎么|怎样|能否|可不可以|是否可以|可以).{0,16}(?:撤回|撤销|取消(?:我的)?(?:改址|退款|撤单|取消订单)申请)|(?:撤回|撤销).{0,60}(?:需要多久|可以吗|能行吗|成功了|有没有|怎么办|有费用|收[取款]手续费)/
const englishRepeat =
  /\b(?:do not|don['’]?t|never)\s+(?:(?:submit|apply for|issue|start|send|request|create|process|place)\s+)?(?:another|a new|a second|a duplicate|the same|again|resubmit|repeat)\b|\bkeep (?:my |the )?(?:original|first|previous) (?:request|application|refund|cancellation|address change)\b/i
const application =
  /(?:撤回|撤销|取消)(?:我)?(?:的)?(?:刚才|刚刚|上次|之前|刚才那笔|前面|先前|这笔|那笔|原来?|上一笔)?(?:的)?(?:申请|提交|办理)?(?:的)?(?:订单(?:号)?)?(?:[a-z0-9_-]{0,36}\d[a-z0-9_-]{0,36})?(?:上的?|的)?(改址|(?:修改|变更|更改|改)(?:收货)?地址|(?:收货)?地址的?(?:变更|修改|更改)|退款|退货|取消订单|撤单|订单取消)(?:的)?(申请|请求|操作)?/i
const enWithdrawal =
  /\b(?:withdraw|cancel|retract|revoke|stop)\s+(?:(?:my|the|that|this|previous|pending|earlier|order|last|original)\s+){0,4}(address change|change of address|cancellation|refund)\b/i
const stopped =
  /(改址|修改(?:收货)?地址|退款|取消订单|撤单)(?:这个|这笔|的)?(?:申请|请求)?(?:我)?(?:先|暂时)?(?:不要处理|不用办|不用|不办|撤回|撤销|不要办|别办|不要了|不需要)(?:掉|一下)?(?:了)?(?:吧|啊|谢谢)?(?:$|[a-z0-9])/i
const addressStop =
  /(?:不|别|不要|不用|撤销|撤回)(?:再)?(?:修改|更改|改|换)(?:(?:收货)?地址|[到成为].{0,150}(?:市|路|街|号|区|省|巷))|(?:收货)?地址(?:先)?(?:不要|不用|别|不)改|^(?:我)?不改了/
export const withdrawOriginal =
  /^(?:请|麻烦|帮我|还是)?(?:撤回|撤销|取消)(?:我)?(?:原来?|之前|上次|刚才|前面)的?(?:申请|请求|操作)(?:吧|了)?[.!！。 ]*$/

function operation(label: string) {
  if (/地址|改址|address/i.test(label)) return 'order.address'
  if (/退款|退货|refund/i.test(label)) return 'order.refund'
  return 'order.cancel'
}

// The object of cancellation is an existing refund application. Keep
// the original text for ID validation, including any ASR digit boundaries.
export function refundApplicationDecision(text: string): 'withdraw' | 'keep' | undefined {
  if (!/退款(?:申请|请求)|(?:申请|提交)的退款/.test(text) || !/取消|撤回|撤销|撤掉/.test(text)) return
  const compact = text.normalize('NFKC').replace(/\s+/g, '')
  if (
    /(?:我)?(?:没(?:有)?(?:说|同意|要求)|是问|问的是)[,;。]|哪有说|谁让|凭什么|还没决定|(?:这话)?不是我说的|我只是问/.test(
      compact,
    ) ||
    (/(?:保留|保持不变|继续办理|不动)/.test(compact) && compact.split('退款申请').length > 2) ||
    /(?:不要|不用|不必|别|请勿|不准|不能|不要再)[,;。](?:请|帮我)?(?:撤回|撤销|取消)/.test(compact) ||
    /(?:不要|不用|不想|不必|不希望|不打算|不(?=撤)|没叫|不准|不许|不得|禁止|暂时不|暂不|不同意|不愿|不是|别|没(?:有)?(?:打算|说|让|要|同意)|请勿)[^,;。]{0,36}(?:取消|撤销|撤回)/.test(
      compact,
    ) ||
    /[?？]|吗|么|能否|是否|怎样|怎么|如何|可不可以|能不能|要不要|要多久|多长时间|需要几天|有没有|会不会|是不是|需不需要|要收费|考虑|如果|假如|假设|想知道|想了解|询问|问问|请问|需要(?:收取?)?(?:手续费|费用)/.test(
      compact,
    )
  )
    return 'keep'
  const command = compact
    .replace(/[,。]?(?:(?:订单号?是?|单号是?)[:：]?)?SC\d{8}/i, '')
    .replace(/[,。]?(?:手续费|费用)太(?:贵|高)了?[。!.]?$/, '')
    .replace(/,?谢谢[。!.]?$/, '')
    .replace(/^,|[。!.]$/, '')
    .replace(/(?:申请|提交)的退款(?!申请)/, '退款申请')
    .replace('退款请求', '退款申请')
    .replace(/^其余的/, '')
    .replace(/^(?:请[您你]?|劳烦[您你]?|麻烦[您你]?)?(?:帮忙|帮我)?(?:直接)?(?=撤回|撤销|撤掉|取消)/, '')
    .replace(/(?:啊|哈|啦|哦|了)$/, '')
    .replace(/麻烦您(?=撤回|撤销|撤掉|取消)/, '麻烦')
    .replace(/^这笔的退款申请/, '这笔退款申请')
  if (
    /^(?:请|麻烦[你您]?|帮我|请帮我|我(?:只)?想|我要)?(?:只|先)?(?:取消|撤回|撤销|撤掉)(?:一下)?(?:我|我的|我对|对)?(?:刚才|刚刚|之前|原来)?(?:提交)?的?(?:这单|这笔|那笔|订单)?(?:提交|刚才)?(?:上?的)?(?:这笔|那笔|这个|那个)?退款申请(?:吧|掉)?$/.test(
      command,
    ) ||
    /^(?:我想|请|麻烦你?)?(?:把|将)?(?:我对|我)?(?:刚才?|之前|刚刚|上次)?(?:提交|申请)?的?(?:订单)?(?:刚(?:才)?发起)?的?(?:这笔|那笔|这个|那个)?退款申请,?(?:请你?|麻烦你?|想|需要|我决定)?(?:帮我|给我)?(?:取消|撤回|撤销|撤掉)(?:(?:掉|一下)?吧?|了吧)$/.test(
      command,
    )
  )
    return 'withdraw'
}

// Keep each clause a literal substring. Only punctuation, standalone
// courtesy words and coordinating conjunctions may be removed. In
// particular a third clause can qualify both preceding commands.
const courtesy = /^(?:谢谢(?:你|您)?(?:了|啦|啊|哦)?|多谢|麻烦了)$/
const conjunction =
  /^(?:然后|另外|还有|同时|并且?)(?=(?:请|麻烦|帮|劳烦|先|保留|撤回|撤销|不要|别|查|订单|[sSＳｓ]))/
export function refundClauses(text: string) {
  return text
    .trim()
    .replace(/[。！!.]+$/, '')
    .split(/[,，;；。!！、\r\n]+|(?:并且?|同时)(?=(?:请)?(?:保留|撤回|撤销))/)
    .map((p) => p.trim().replace(conjunction, ''))
    .filter((p) => p && !courtesy.test(p) && !/^(?:然后|另外|还有|同时|并且)$/.test(p))
}

// A pause or correction in the same turn must be considered before
// the generic refusal path can act on an isolated first clause.
export function pausedWithdrawal(text: string) {
  if (!/撤回|撤销|撤掉|取消/.test(text) || !/[,，;；。!！、\r\n]/.test(text)) return false
  return /[,;。!、\n](?:但是|但|不过|还是)?(?:我|你|您|请)?(?:刚才|暂时|先)?(?:别|不|不要|不用|不必|请勿|暂缓)(?:操作|执行|处理|动|办(?:理)?)(?:了|吧)?(?:[,;。!、\n]|$)|[,;。!、\n](?:我|请)?(?:刚才|暂时|先)?(?:说错了(?:请忽略)?|等(?:一?等|一下|我确认)|只是说说(?:而已)?|还没决定|不确定|先别办|这是(?:举例|个例子)|算了|不是要真的撤|不撤了|我是问怎么撤回)(?:[,;。!、\n]|$)/.test(
    text.normalize('NFKC').replace(/[^\S\n]/g, ''),
  )
}

// Select only an independently numbered command. Never discard a
// detached negation, a conflicting instruction or a trailing question
// about the proposed withdrawal when reconstructing a historical turn.
export function refundWithdrawalClause(text: string) {
  if (refundApplicationDecision(text) === 'withdraw') return text
  if (!/退款(?:申请|请求)/.test(text) || !/撤|取消/.test(text)) return
  const pair = refundClauses(text)
  if (pair.length !== 2) return
  const index = pair.findIndex((part) => refundApplicationDecision(part) === 'withdraw')
  if (index < 0) return
  const request = pair[index].trim()
  // Match the same full-width and spoken prefixes as the order binder.
  // Preserve the raw clause for ownership checks. A gap within the digits
  // is never a valid separator, even if the other clause is well formed.
  const normalized = pair.map(normalizeOrderText)
  if (normalized.some((p) => /[a-z0-9]\s+[a-z0-9]/i.test(p))) return
  const id = /SC\d{8}/i.exec(normalized[index])?.[0].toUpperCase()
  if (!id) return
  const other = normalized[1 - index].replace(/\s+/g, '')
  const same = /SC\d{8}/i.exec(other)?.[0].toUpperCase()
  const named = other.replace(/(?:订单号?)?SC\d{8}的?/i, '')
  if (
    /^(?:其[他余]的?(?:申请|请求)?(?:先)?(?:保留|不变|不要动|别动)|(?:请)?保留其[他余]的?(?:申请|请求))$/.test(
      other,
    )
  )
    return request
  if (
    same &&
    same !== id &&
    /^(?:订单到哪了|(?:退款|取消订单)(?:申请)?(?:怎么样了|有没有到账))\??$/.test(named)
  )
    return request
  const distinct = /(?:撤单|取消订单|改址|修改地址)的?(?:申请|请求)/.test(named)
  if (!distinct && (!same || same === id)) return
  const kept = named.replace(/(?:原)?(?:退款|撤单|取消订单|改址|修改地址)(?:的?(?:申请|请求))?/, '')
  if (
    /^(?:请|我)?(?:先)?(?:保留|不要动|别动|保持不变|继续办?(?:理)?|(?:不要|不想|别|不用|请勿)(?:取消|撤回|撤销))$/.test(
      kept,
    )
  )
    return request
  if (
    same &&
    /^(?:请问)?(?:退款|取消订单|撤单)申请(?:是否|是不是)?还在(?:审批|办理|处理中?)吗?[?]?$/.test(named)
  )
    return request
}

// Only reuse the imperative grammar for a unique alias. Return the
// original clause so order parsing and keyword ownership remain exact.
export function aliasRefundDecision(text: string, rules: IntentRule[]) {
  if (!/撤回|撤销|取消|撤掉/.test(text) || !/SC\d{8}/i.test(normalizeOrderText(text))) return
  let candidate: { clause: string; rule: IntentRule } | undefined
  let protect = false
  for (const rule of rules) {
    if (rule.type === 'order.refund' || !rule.capabilityId) continue
    for (const keyword of rule.keywords) {
      const term = keyword.trim()
      const start = text.indexOf(term)
      if (!term || start < 0 || /[，,；;。！？!？]|SC\d|[否不勿别没撤取]/i.test(term)) continue
      if (ruleOperation(rule, rules) !== 'order.refund') break
      const end = start + term.length
      const word = /^(申请|请求)/.test(text.slice(end)) ? '退款' : '退款申请'
      const canonical = text.slice(0, start) + word + text.slice(end)
      // If the same named application is both retained and withdrawn,
      // do not let the fallback split cancel it and then apply anew.
      if (text.indexOf(term, end) >= 0 && /保留|保持不变|不要撤|别撤/.test(text)) {
        const ids = normalizeOrderText(text).match(/SC\d{8}/gi)
        if (ids && new Set(ids.map((id) => id.toUpperCase())).size === 1) protect = true
      }
      if (refundApplicationDecision(canonical) === 'keep') protect = true
      const selected = refundWithdrawalClause(canonical)
      if (!selected) continue
      const from = canonical.indexOf(selected)
      if (start < from || start + word.length > from + selected.length) continue
      if (candidate && candidate.rule !== rule) return
      candidate = { rule, clause: text.slice(from, from + selected.length + term.length - word.length) }
    }
  }
  return candidate ?? (protect ? ('keep' as const) : undefined)
}

export function aliasRefundWithdrawal(text: string, rules: IntentRule[]) {
  const decision = aliasRefundDecision(text, rules)
  return decision === 'keep' ? undefined : decision
}

export function preventResubmission(raw: string) {
  if (!/[保不无别勿只仅]|\b(?:do|don|never|keep)\b/i.test(raw)) return false
  const compact = raw.replace(/\s/g, '')
  if (/(?:重复|重新|再次)(?:查|看|问)/.test(compact)) return false
  return preventRepeat.test(compact) || retain.test(compact) || englishRepeat.test(raw)
}

// Match only the refused clause, keeping the order and any independent
// replacement in their own clauses. Policy questions are handled by caller.
export function applicationWithdrawal(raw: string) {
  if (!/[撤取不别]|\b(?:withdraw|cancel|retract|revoke|stop)\b/i.test(raw)) return
  const compact = raw.replace(/\s/g, '')
  const named = application.exec(compact)
  if (named && !/(?:不要|不用|别|不)取消/.test(compact) && (!named[0].startsWith('取消') || named[2]))
    return operation(named[1])
  const after = stopped.exec(compact)
  if (after) return operation(after[1])
  if (/订单(?:先)?(?:不要|不用|不|别)取消了(?:吧|啊)?(?:$|[a-z0-9])/i.test(compact)) return 'order.cancel'
  if (addressStop.test(compact)) return 'order.address'
  const english = enWithdrawal.exec(raw)
  if (english) return operation(english[1])
}

export function repeatedOperation(raw: string) {
  const text = raw.replace(/\s/g, '')
  if (/改址|地址|\baddress\b/i.test(raw)) return 'order.address'
  if (/退款|退货/.test(text) || /\brefund\b/i.test(raw)) return 'order.refund'
  if (/撤单|取消订单|订单取消|取消申请/.test(text) || /\bcancel(?:lation)?\b/i.test(raw))
    return 'order.cancel'
}

// These short commands omit the action itself. Use a whole-utterance
// grammar so a hold on a different subject (e.g. an appointment or a
// shipment) cannot select an order. The caller separately verifies IDs
// on the unmodified transcript before choosing any request.
const stopProcessing =
  /^(?:(?:算了|先等等|暂时|先|还是|我|也|就|请|麻烦你?|帮我|给我|不对|我说的是|我是说)){0,5}(?:别|不要|不用|不必|不想|不)(?:再|继续|再继续)?(?:帮我|给我|真的)?(?:办[理]?|处理|执行|操作|提交)(?:了|了吧|吧|啦|啊|谢谢)?$/
const originalStatus =
  /^(?:先等(?:等|一下)|等等|等一下)?(?:那|请问|我想问)?我?(?:之前|原来|刚才|刚刚|上次|前面|上一|上一个|这|那)(?:申请|提交)?的?[这那]?(?:一?[笔单个项])?的?(?:申请|请求|操作|审批)?(?:现在)?(?:还算(?:数|不算)?|还(?:有|生)?效|还在(?:(?:等(?:待)?)?审批中?|处理)?|是否有效|仍然有效|还会(?:执行|办理|处理)|还作数)(?:了吗|吗|么|呢|呀|啊)?$/
const duplicateOnly =
  /^(?:请|麻烦|先)?(?:别|不要|不用)(?:再|重复|重新)(?:办[理]?|操作|执行|处理|提交|申请)(?:一次|一遍|第二次|第二遍)(?:了|了吧|吧)?$/
export function processingControl(text: string) {
  if (!/[办等算执效处作保提急]/.test(text) || text.length > 160) return
  const compact = text.normalize('NFKC').replace(/[\s,.。!?、:;]+/g, '')
  const key = compact
    .replace(/取消订单号?/g, '撤单')
    .replace(/(?:订单号?|单号)?[a-z]{0,8}[-_]?\d{1,24}/gi, '')
  // A named application can replace the pronoun even while the agent
  // is asking which one to withdraw. Bind the ID on the original text.
  if (
    originalStatus.test(key) ||
    (/^(?:订单号?|单号)?[a-z]{0,8}[-_]?\d{3,24}的申请/i.test(compact) && originalStatus.test('这笔' + key)) ||
    /^(?:先等等|先等一下)申请(?:已经|已)?提交过?了[吗么没]$/.test(key)
  )
    return 'status'
  if (/^(?:请|那)?(?:先等等|先等一下|等等|等一下|先?别着?急)(?:啊|吧|哈)?$/.test(key)) return 'wait'
  if (
    duplicateOnly.test(key) ||
    /^(?:我想|我要|请|请帮我)?(?:保留|不要撤回|别撤回)的?(?:退款|取消订单|改址)?(?:申请)?$/.test(key)
  )
    return 'keep'
  if (/^(?:保留(?:别再|不要再)办理?了?|(?:别再|不要再)办理?了?保留)$/.test(key)) return 'split'
  const action = key
    .replace(
      /(?:刚才|之前|上次|上一个|上一笔|这|那)(?:的?[这那]?)?(?:一?[笔单个项])?(?:的)?(?:申请|请求|操作)?/,
      '',
    )
    .replace(/(?:取消订单|取消申请|撤单|申请退款|退款|改址)(?:申请)?/, '')
  if (stopProcessing.test(action.replace(/等(?:一下|会儿?)我再说$/, ''))) return 'withdraw'
}

// The whole answer must describe the proposal in focus. A question
// ("不能办吗？") or a refusal about another subject cannot revoke it.
const reconsider =
  /^(?:我|让我|容我|那我)?(?:想|还?要|得)?(?:还在|先|再|正在|暂时|先再)?(?:考虑(?:下|一下|考虑|一会儿?|一会儿再说)?|还没想好|没想好|不考虑了)(?:呢|吧|啊|哈)?$/
const cannotProceed =
  /^(?:我|这笔|这单|现在|这个申请)?(?:还|先|暂时还?|现在)?(?:不能|不可以|不允许|不许)(?:再|继续)?(?:办理?|审批|处理|提交|执行|操作)(?:了|啊|啦|了吧)?$/
const briefRefusal =
  /^(?:我)?(?:(?:先|暂时|还是)?(?:不用了|不要了|不需要了)|暂时不要|(?:只(?:是)?|就)(?:想)?(?:先|随便)?(?:问问|咨询|问|了解|知道|询价|问个价)(?:一下|下)?(?:是不是|要不要|是否)?(?:收费|费用|价格|手续费|报价|多少钱)?(?:没有要申请|不申请|而已)?)(?:吧|啊|哈|谢谢)?$/
const priceFirst =
  /^(?:请你?|麻烦你?|我|想|让[我你]|帮我|给我|等我){0,4}先(?:帮我|给我|让我)?(?:查(?:询|查)?|核实|核对|确定|确认|告诉我|说明|问(?:问|清楚)?|看看?|了解|报)(?:一下|下|清楚)?(?:到底)?(?:要|需要|是否|有没有|收不收|要不要|会不会|有无)?(?:多少|额外)?(?:费用|手续费|服务费|价格|报价|收费|费|扣钱|多少钱|收钱|付费|扣费)(?:多少|标准|情况|怎么收)?(?:之后|以后|后)?(?:再|才)?(?:办理?|处理|提交|执行|说|决定|考虑|退)?(?:可以吗|好吗|行吗|吗|吧|啊|谢谢)?$/
const feeFirstEn =
  /^(?:please |could you |can you )?(?:first )?(?:check|quote|confirm|verify|tell me|let me know) (?:the |any |my )?(?:fees?|charges?|costs?|price|amount) (?:first|before (?:you )?(?:submit|proceed(?:ing)?|process|processing|submitting)(?: it)?)[.!? ]*$/i

export function submissionLimit(text: string) {
  if (feeFirstEn.test(text)) return 'fee'
  if (!/[先暂还只就考虑想不]/.test(text)) return
  const key = text.normalize('NFKC').replace(/[\s,.。!、:;…]+/g, '')
  if (briefRefusal.test(key) || cannotProceed.test(key) || reconsider.test(key)) return 'decline'
  if (priceFirst.test(key.replace(/\?$/, ''))) return 'fee'
  if (
    /^(?:请)?先(?:别|不要|不用)(?:办理?|提交|操作|处理|执行)(?:我)?(?:想|要)?(?:先)?(?:确认|核实|了解)(?:一下|下)?(?:费用|手续费|价格)$/.test(
      key,
    )
  )
    return 'fee'
  if (
    /^(?:请)?先把(?:费用|金额|手续费)(?:给我|让我)?(?:确认|核实|核对)(?:一下|下)?(?:再|才)(?:办理?|处理|提交|执行)$/.test(
      key,
    )
  )
    return 'fee'
  if (/^(?:请)?先(?:让我|给我)?确认(?:一下|下)?(?:再|才)(?:办理?|处理|执行|提交)$/.test(key)) return 'confirm'
  if (/^(?:我|让我|请)?先(?:给我|帮我)?(?:确认|确定|核实|核对)(?:下|一下)?(?:吧|再说)?$/.test(key))
    return 'confirm'
}

// A final prohibition belongs to the proposed change, even if the
// preceding clause contains an otherwise complete, affirmative request.
// Recheck the source before dispatching a historical approval as well.
const withheld =
  /(?:^|[，,。;；！!？?、\s]|[0-9０-９])(?:请|我|还是|就)?(?:先|暂时|暂且)?(?:(?:别|不要|不用|不必|请勿|不)(?:真的|实际|帮我|给我)?(?:办[理]?|处理|执行|操作|提交)(?:了|吧|了吧)?|只(?:是|想)?(?:问问|咨询(?:一下)?|了解(?:一下)?)|(?:不要|不用)了|暂时不要|先?等等|暂停|暂缓|等我确认|先不办了|先?别着急|还在考虑|考虑一下|(?:do not|don['’]?t|never) (?:submit|execute|process)(?: it| this| the request)?|(?:i am |i['’]m )?(?:just|only) asking)(?:啊|哈|谢谢)?[，,。;；！!？?、.\s]*$/i
export function withholdsChange(text: string) {
  return /[不别勿只等暂停缓考虑]|\b(?:do|don|never|asking)\b/i.test(text) && withheld.test(text)
}
