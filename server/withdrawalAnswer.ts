import { normalizeOrderText, orderReference } from './orderReference.ts'
import { ruleOperation } from './orderInquiry.ts'
import type { IntentRule } from '../shared.ts'

// A number inherits "withdraw" only in a complete answer to an open
// selection. Keep clauses have their own grammar and cannot supply IDs.
const pick =
  /^(?:我说的就是|我说的是|我指的是|我的意思是|应该是|我是说|刚刚说的是|刚才说的是|上一笔指的就是|就是|是|就|只|我的)?(?:我?(?:请帮我|帮我|请|要|想|只|照常)?(?:撤回|撤销|撤)(?:的是)?)?(?:这|那)?(?:一?[笔个])?(?:申请|请求)?(?:订单号?|单号)?(?:是|为|:)?@(?:的)?(?:这|那)?(?:一?[笔个])?(?:的)?(?:申请|请求)?(?:照常撤回|撤回|撤销|就行)?$/
const object = /(?:申请|请求)?(?:订单号?|单号)?@的?(?:那笔|这笔)?的?(?:申请|请求)?/
const retain =
  /^(?:我)?(?:决定|还是)?(?:也|先|请)?(?:不要动|别动|保留|留着|不动|(?:别|不(?:想|用|要|打算)?)撤(?:回|销)?|不是)(?:了|吧)?$/
const keepOriginal =
  /^(?:我)?(?:决定|还是)?(?:先|请)?(?:保留(?:原|原来|之前)?的?申请|(?:原申请)?继续办理|(?:不(?:想|用|要)?|别)撤(?:回|销)?(?:原申请)?)(?:了|吧)?$/

type Clause = { id: string; select: boolean; rules: IntentRule[]; independent?: boolean }

function polarity(text: string) {
  if (object.test(text) && retain.test(text.replace(object, ''))) return false
  if (pick.test(text)) return true
}

function clause(raw: string, rules: IntentRule[]): Clause | undefined {
  const { ids, ambiguous, slotOnly } = orderReference(raw)
  if (ambiguous || ids.length !== 1) return
  const id = ids[0]
  if (slotOnly && !/^继续/.test(raw)) return { id, select: true, rules: [] }
  const normalized = normalizeOrderText(raw).toUpperCase()
  if (normalized.includes('@')) return
  const text = normalized.replace(id, '@').replace(/\s/g, '')
  const select = polarity(text)
  if (select !== undefined) return { id, select, rules: [] }
  if (/进度|状态|结果|到哪|是否|有没有|已经|问一下|什么时候/.test(text)) return

  // Bind only the business named in this clause. Neither a configured
  // keyword nor a polite application should erase a negative or a question.
  const matched: IntentRule[] = []
  let positive: boolean | undefined
  for (const r of rules) {
    for (const word of r.keywords) {
      const label = word.trim().replace(/\s/g, '').toUpperCase()
      if (!label || /[@否不勿别没撤问]/.test(label) || !text.includes(label)) continue
      // The built-in cancellation keyword is “取消”. Consume the
      // complete service name without turning it into another ID label.
      const business =
        r.type === 'order.cancel' && label === '取消' && text.includes('取消订单') ? '取消订单' : label
      const value = polarity(text.replace(business, ''))
      if (value === undefined) continue
      if (
        value &&
        !/撤回|撤销/.test(text) &&
        /申请(?:退款|退货|取消|改址)|重新|发起|办理退款|(?<!申)请|我要|我想/.test(text)
      )
        continue
      if (positive !== undefined && value !== positive) return
      positive = value
      matched.push(r)
      break
    }
  }
  if (positive !== undefined) return { id, select: positive, rules: matched }
}

function clauses(raw: string) {
  const parts = raw
    .trim()
    .replace(/[,， ]*谢谢[。.!！ ]*$/, '')
    .replace(/[。.!！ ]+$/, '')
    .split(/[,，;；。]/)
    .map((v) => v.trim())
  if (parts.length === 1 && orderReference(parts[0]).ids.length === 2) {
    const split = parts[0].indexOf('不是')
    if (split > 0) return [parts[0].slice(0, split).trim(), parts[0].slice(split)]
  }
  return parts
}

export function withdrawalAnswer(raw: string, rules: IntentRule[]) {
  if (raw.length > 180 || /[?？]/.test(raw)) return
  const parts = clauses(raw)
  if (parts.length > 2) return
  // One ID heading two complementary business clauses is shared.
  // Never borrow it from a trailing retained order.
  if (parts.length === 2 && /^只撤回退款(?:申请)?$/.test(parts[1])) {
    const prefix = parts[0].replace(/保留取消订单的?申请$/, '').trim()
    if (prefix !== parts[0] && orderReference(prefix).slotOnly) return clause('撤回退款 ' + prefix, rules)
  }
  const first = clause(parts[0], rules)
  if (!first) return
  if (parts.length === 1) return first.select ? first : undefined
  const other = clause(parts[1], rules)
  if (!other || first.select === other.select || first.id === other.id) return
  const selected = first.select ? first : other
  const word = parts[first.select ? 0 : 1]
  // A fresh, fully named imperative may change the business. A label
  // alone or an unbound order may only select the original candidates.
  if (selected.rules.length === 1 && /撤回|撤销/.test(word) && /申请|请求/.test(word))
    selected.independent = true
  return selected
}

// A missed reply on an older server is not an open slot. Require a
// fresh decision, never infer a withdrawal from another bare number.
export function reviewDecision(raw: string, rules: IntentRule[]) {
  if (raw.length > 180 || /[?？]|吗|是否|是不是|先等等/.test(raw)) return
  const parts = clauses(raw)
  if (parts.length > 2) return
  const decisions = parts.map((p) => {
    const compact = p.replace(/\s/g, '')
    if (keepOriginal.test(compact)) return { id: undefined, select: false, rules: [] as IntentRule[] }
    const named = compact.match(/^(?:我|请)?保留(?:原来?|之前)的?(.{1,30})申请$/)
    if (named) {
      const matches = rules.filter((r) =>
        r.keywords.some(
          (word) =>
            word === named[1] || (r.type === 'order.cancel' && named[1] === '取消订单' && word === '取消'),
        ),
      )
      if (matches.length) return { id: undefined, select: false, rules: matches }
      return
    }
    if (/不是/.test(p)) return
    const item = clause(p, rules)
    if (item?.select && !/撤回|撤销/.test(p)) return
    return item
  })
  const [first, second] = decisions
  if (!first || parts.length === 1) return first
  if (!second || first.select || second.select || (first.id && second.id && first.id !== second.id)) return
  return second.id ? second : first
}

// The withdrawal and the underlying operation have different outcomes.
// Require an explicit service and a complete question. An omitted order
// opens a read slot only. Never take an ID from a different clause.
const resultQuestion =
  /^(?:现在|到底)?(?:(?:是否|有没有|是不是)(?:已经|已)?被?撤(?:回|销)(?:成功|完成)?了?|(?:已经|已)?被?撤(?:回|销)?(?:成功|完成)?了(?:吗|没|没有|么)|撤(?:回|销)(?:成功|完成)(?:吗|没有|没)|撤(?:回|销)(?:结果|进度|状态)(?:如何|怎么样了?|是什么|呢)?)$/
const resultAfterVerb =
  /^(?:成功|完成)?了(?:吗|么|没|没有)$|^(?:成功|完成)(?:吗|没有|没)$|^(?:结果|进度|状态)(?:如何|怎么样了?|是什么|呢)?$/

export function unnamedWithdrawalInquiry(raw: string) {
  if (raw.length > 80 || !raw.includes('撤')) return false
  const question = raw
    .replace(/\s/g, '')
    .replace(/[?？。.!！]+$/, '')
    .replace(/^(?:请问)?(?:我)?(?:刚才|之前|这笔|刚刚)?的?(?:申请|请求)?/, '')
  return resultQuestion.test(question)
}

export function withdrawalInquiry(raw: string, rules: IntentRule[]) {
  if (raw.length > 180 || !/撤|withdraw|退款申请呢/i.test(raw)) return
  if (!/吗|没|么|是否|是不是|进度|结果|状态|申请呢|withdraw/i.test(raw)) return
  const { ids, ambiguous } = orderReference(raw)
  if (ambiguous || ids.length > 1) return
  const normalized = normalizeOrderText(raw).toUpperCase()
  if (normalized.includes('@')) return
  const id = ids[0]
  const text = id ? normalized.replace(id, '@') : normalized
  if (id && !text.includes('@')) return
  if (
    /^(?:DID YOU WITHDRAW (?:MY |THE )?REFUND(?: REQUEST)?|(?:WAS|HAS) (?:MY |THE )?REFUND(?: REQUEST)?(?: FOR (?:ORDER )?@)? (?:BEEN )?WITHDRAWN)(?: FOR (?:ORDER )?@)?[?.]*$/i.test(
      text.trim(),
    )
  )
    return { orderId: id, operation: 'order.refund' as const }
  const compact = text.replace(/\s/g, '').replace(/[?。!.]+$/, '')
  const subject = compact.replace(
    /^(?:请问|请查一下|帮我查一下|我想知道)?(?:我(?:之前说的|申请的|的)?)?(?:这笔|之前的)?/,
    '',
  )
  const prefix = /^(撤回|撤销)?的?(?:(?:订单号?|单号)?@[,的]?)?/.exec(subject)!
  const body = subject.slice(prefix[0].length)
  const asks = (service: string) => {
    if (!body.startsWith(service)) return false
    const rest = /^(申请|请求)?(?:(?:订单号?|单号)?@)?的?(.+)$/.exec(body.slice(service.length))
    if (!rest) return false
    const [, request, question] = rest
    return prefix[1]
      ? resultAfterVerb.test(question)
      : resultQuestion.test(question) || (!!request && question === '呢')
  }
  if (asks('退款') || asks('退货')) return { orderId: id, operation: 'order.refund' as const }
  if (asks('取消订单') || asks('撤单')) return { orderId: id, operation: 'order.cancel' as const }
  if (asks('改址')) return { orderId: id, operation: 'order.address' as const }
  // The receipt resolver will also verify the original alias and grant.
  const matches = new Set<NonNullable<ReturnType<typeof ruleOperation>>>()
  for (const rule of rules) {
    if (!rule.enabled || !rule.keywords.some((w) => w.trim() && asks(w.toUpperCase().replace(/\s/g, ''))))
      continue
    const operation = ruleOperation(rule, rules)
    if (operation) matches.add(operation)
  }
  if (matches.size === 1) return { orderId: id, operation: [...matches][0] }
}

// A refusal in one clause cannot license an action in another. Accept
// only a complete keep and a separately numbered, read-only question.
export function retainedRead(raw: string, rules: IntentRule[]) {
  if (raw.length > 180) return
  const parts = clauses(raw)
  if (parts.length !== 2) return
  for (const [i, part] of parts.entries()) {
    if (/不是|[?？]/.test(part)) continue
    const kept = clause(part.replace(/这笔继续退款$/, '这笔保留退款'), rules)
    if (!kept || kept.select) continue
    const input = parts[1 - i]
    const { ids, ambiguous } = orderReference(input)
    if (ambiguous || ids.length !== 1 || ids[0] === kept.id) continue
    const orderId = ids[0]
    const text = normalizeOrderText(input)
      .toUpperCase()
      .replace(orderId, '@')
      .replace(/\s/g, '')
      .replace(/[?？]$/, '')
    const subject = text.replace(/^(?:我想|请|帮我)?(?:查(?:询|一下)?)?(?:订单号?|单号)?@的?/, '')
    if (subject === text) continue
    if (/^(?:物流|快递)(?:进度|状态|到哪了)?$/.test(subject))
      return { orderId, input, operation: 'logistics.query' as const }
    const match = subject.match(
      /^(退款|退货|取消订单|改址)?(?:申请)?(?:的)?(?:进度|状态|处理了吗|有结果了吗|到哪一步了)(?:是什么|怎么样了)?$/,
    )
    if (match)
      return {
        orderId,
        input,
        operation:
          match[1] === '取消订单'
            ? ('order.cancel' as const)
            : match[1] === '改址'
              ? ('order.address' as const)
              : match[1]
                ? ('order.refund' as const)
                : undefined,
      }
  }
}
