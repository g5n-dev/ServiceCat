import type { Intent, Message, Session } from '../shared.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import { normalizeOrderText, orderReference, orderStatusQuestion } from './orderReference.ts'
import { withdrawalAnswer } from './withdrawalAnswer.ts'

// Manual conversations never become planner inputs. A customer can still
// dispute a pending write while talking to an employee. Identify which
// records need a human check, without creating or revoking any task.
const cue =
  /撤回|撤销|撤掉|收回|只撤(?!单)|取消.{0,48}(?:退款|申请|改址)|不(?:要|用|再)?退(?:款|了)|不要退(?![货回])|(?:别|不要|不用|不)再?办(?:理)?了?|退款(?:申请)?(?:取消|作废|都不要了)|退款申请.{0,10}取消|\b(?:withdraw|retract|revoke|cancel)\b/i
const question =
  /[?？]|吗|如何|怎样|怎么|(?<!就)可以|能否|是否|能不能|有没有|什么时候|进度|状态|结果|流程|政策|查一下|咨询|想了解|请解释|解释下|(?:已|已经)撤(?:回|销)|\b(?:whether|how|when|can|could|status|check)\b/i
const negated =
  /(?:别|不|勿|没|无需|并非|取消对).{0,14}(?:撤|收回|取消|作废)|(?:撤回|撤销).{0,22}(?:算了|不用了|别了|不需要了)|\b(?:not|never|don['’]?t|keep)\b/i
const keep = /保留|照常|继续(?:办|退)/
const conditional = /如果|假如|若|只有|除非|只要|要是|(?<!刚)才(?:能|可以)?撤|\b(?:if|unless|provided)\b/i
const openEnded =
  /(?:撤回|撤销|收回)(?:全部|所有|这笔|那笔|刚才|之前|上次|上一笔|原来|我的|原|申请|请求|操作|两笔)|^(?:请|帮我|我要|我想|我)?撤(?:回|销)(?:吧|了)?[。！!]*$|\b(?:application|request|withdraw|revoke)\b/i

function business(text: string) {
  if (/退款|退货|返款|不(?:要|用|再)?退(?:了|$)|\brefund\b/i.test(text)) return 'order.refund'
  if (/改址|地址|\baddress\b/i.test(text)) return 'order.address'
  if (/取消订单|撤单|订单取消|取消申请|\bcancell?ation\b/i.test(text)) return 'order.cancel'
}

// Only a grammatical list shares a predicate. Merely mentioning two
// services (e.g. "keep the cancellation, withdraw the refund") does not.
const services = /退款|退货|改址|地址|取消订单|撤单|\b(?:refund|address|cancell?ation)\b/gi
const joined = /^(?:申请|请求)?\s*(?:和|与|及|以及|、|and)\s*$/i

function listedOperations(text: string) {
  if (!/和|与|及|、|\band\b/i.test(text)) return
  const names = text.match(services)
  if (!names || names.length < 2) return
  const separators = text.split(services).slice(1, -1)
  if (separators.every((s) => joined.test(s))) return names.map(business)
}

function ownersFor(session: Session) {
  // Created lazily only when the transcript contains a relevant human turn.
  // Use journal positions, including on restored rows with tied timestamps.
  const positions = new Map<string, number>()
  session.messages.forEach((m, n) => {
    if (m.role === 'user' && !m.caseInfo?.humanOnly && !m.phoneControl && !m.caseInfo?.backchannel)
      positions.set(m.id, positions.has(m.id) ? -1 : n)
  })
  const owners: { intent: Intent; at: number; operation: string; orderId: string }[] = []
  for (const intent of session.intents) {
    if (!intent.messageId) continue
    const orderId = intent.entities.orderId
    if (!orderId || intent.orderAttemptAbsent || intent.inquiryFor || intent.status === 'provisional')
      continue
    const operation = intent.orderAttempt?.operation ?? intent.type
    if (!isOrderWrite(operation)) continue
    const at = positions.get(intent.messageId)
    if (at === undefined || at < 0) continue
    owners.push({ intent, at, operation, orderId })
  }
  // Most sessions have few writes. Build buckets only for a long ledger
  // with repeated, numbered disputes, and only within this projection.
  let numbered = false
  let byOrder: Map<string, typeof owners> | undefined
  return (id?: string) => {
    if (!id || owners.length <= 8) return owners
    if (!numbered) {
      numbered = true
      return owners
    }
    if (!byOrder) {
      byOrder = new Map()
      for (const row of owners) {
        const bucket = byOrder.get(row.orderId)
        if (bucket) bucket.push(row)
        else byOrder.set(row.orderId, [row])
      }
    }
    return byOrder.get(id) ?? []
  }
}

type Target = { id?: string; operation?: string; alias?: string }

const turnCue = /(?:(?:另外|然后|请|只|我想|先|我|不要|不想|别|不|也|不用){0,5})(?:撤回|撤销|保留|撤|不动)/
const otherSubject = /消息|信息|评价|邮件|发言|短信|投诉|快递|预约|优惠券|发票申请|\bmessage\b/i

// The ASR may omit punctuation between complementary commands. Split
// only when the two orders have independent predicates. Do not combine
// a status question with a command on another order.
function splitSpoken(text: string, ids: string[]) {
  if (ids.length !== 2) return
  const upper = text.toUpperCase()
  const left = upper.indexOf(ids[0])
  const end = left + ids[0].length
  const right = upper.indexOf(ids[1], end)
  if (left < 0 || right < 0) return
  const before = text.slice(0, left)
  const between = text.slice(end, right)
  const after = text.slice(right + ids[1].length)
  const middle = turnCue.exec(between)
  const bothNamed =
    (turnCue.test(before) || question.test(between)) && (turnCue.test(after) || question.test(after))
  if (middle && turnCue.test(before)) {
    const at = end + middle.index
    return [text.slice(0, at), text.slice(at)]
  }
  if ((middle && turnCue.test(after)) || bothNamed) return [text.slice(0, right), text.slice(right)]
}

// A trailing imperative can complete a named application in the previous
// clause. A conditional, status question or retained item cannot supply it.
function clauses(raw: string) {
  // Single commands do not need to allocate or rewrite a clause list.
  // Keep all punctuation and every unpunctuated joiner below on the full path.
  if (!/[,。;\n!?.并但]|然后|\sbut\s|申请(?:不|别)?(?:撤回|撤销|保留)/i.test(raw)) return [raw.trim()]
  return raw
    .replace(
      /((?:退款|取消订单|改址)申请(?:不|别)?(?:撤回|撤销|保留))\s*(?=(?:退款|取消订单|改址)申请)/g,
      '$1,',
    )
    .replace(/(保留|撤回|撤销|不撤)(?:并且?|但是?|然后)(?=(?:请|只)?(?:撤回|撤销|保留))/g, '$1,')
    .replace(/(?:\.\s+|\s+but\s+)(?=(?:please\s+)?(?:keep|withdraw|revoke|retract|do not)\b)/gi, ',')
    .replace(/(退款|退货|改址|取消订单)(?:申请)?,\s*(?:现在)?请撤回(?=$|[。!;])/g, '$1请撤回')
    .split(/[,。;\n!]|(?<=\?)/)
    .map((x) => x.trim())
    .filter(Boolean)
}

type Part = { text: string; reference: ReturnType<typeof orderReference>; operation?: string }

// Permit one shared number when it is a standalone heading or when
// two named businesses contrast on the same order. A retained order
// or an unrelated question cannot supply a missing second order.
function heading(numbered: Part[], action: Part) {
  if (numbered.length !== 1 || numbered[0].reference.ids.length !== 1) return
  const p = numbered[0]
  const id = p.reference.ids[0]
  const label = p.text.toUpperCase().replace(id, '@').replace(/\s/g, '')
  if (
    p.reference.slotOnly ||
    /^(?:订单号?|单号)?@的?(?:退款|退货|取消订单|撤单|改址)?(?:申请|请求)?$/.test(label)
  )
    return { id, operation: action.operation ?? p.operation }
  if (
    action.operation &&
    p.operation &&
    action.operation !== p.operation &&
    (negated.test(p.text) || keep.test(p.text))
  )
    return { id, operation: action.operation }
}

function hypothetical(parts: Part[], index: number) {
  const { text } = parts[index]
  if (conditional.test(text)) return true
  const before = parts[index - 1]?.text
  if (before && conditional.test(before) && !before.endsWith('?')) return true
  const after = parts[index + 1]
  if (!after || after.reference.ids.length) return false
  return (
    /撤(?:回|销)/.test(text) &&
    (text.endsWith('后') || (!/请撤|帮我撤/.test(text) && /(?:扣钱|收(?:钱|费)|手续费)/.test(after.text))) &&
    question.test(after.text)
  )
}

function parseTargets(raw: string) {
  const targets: Target[] = []
  if (!cue.test(raw)) return targets
  const inputs = clauses(raw)
  if (inputs.length > 1 && orderReference(raw).ambiguous) return targets
  const parts: Part[] = []
  for (const text of inputs) {
    const reference = orderReference(text)
    const spoken = splitSpoken(text, reference.ids)
    if (!spoken) parts.push({ text, reference, operation: business(text) })
    else
      for (const fragment of spoken)
        parts.push({ text: fragment, reference: orderReference(fragment), operation: business(fragment) })
  }
  const numbered = parts.length > 1 ? parts.filter((p) => p.reference.ids.length) : []
  for (const [index, part] of parts.entries()) {
    const {
      text,
      reference: { ids, ambiguous },
      operation,
    } = part
    if (
      (parts.length > 1 && !cue.test(text)) ||
      question.test(text) ||
      hypothetical(parts, index) ||
      negated.test(text) ||
      keep.test(text) ||
      otherSubject.test(text) ||
      ambiguous ||
      orderStatusQuestion(text.replace(/(?:之前|刚才)(?=申请的)/g, ''))
    )
      continue
    if (!operation && /\bcancel\b/i.test(text) && !openEnded.test(text)) continue
    // In “A 的退款申请和 B 的取消订单申请，只撤回 A”, the cancellation
    // is a noun in a list of applications, not a second request to revoke.
    if (ids.length > 1 && text.includes('取消订单申请') && !cue.test(text.replaceAll('取消订单申请', '申请')))
      continue
    if (ids.length || numbered.length) {
      const inherited = ids.length ? undefined : heading(numbered, part)
      if (!ids.length && !inherited) continue
      const other = parts.length === 2 ? parts[1 - index] : undefined
      const subject =
        operation ??
        inherited?.operation ??
        (other && (keep.test(other.text) || negated.test(other.text) || other.reference.ids.includes(ids[0]))
          ? other.operation
          : undefined)
      const list = ids.length <= 1 && listedOperations(text)
      if (list) for (const op of list) targets.push({ id: inherited?.id ?? ids[0], operation: op })
      else if (inherited) targets.push(inherited)
      else for (const id of ids) targets.push({ id, operation: subject })
    } else if (operation || openEnded.test(text)) targets.push({ operation })
    else targets.push({ alias: text.toLowerCase() })
  }
  return targets
}

export function humanWithdrawalIndex(session: Session) {
  let owners: ReturnType<typeof ownersFor> | undefined
  // A repeated single-service phrase can vary by native order number.
  // Retain only its literal wording and operation, never the owner or ID.
  // Eight digits here are opaque: no other numeric run, split order, or
  // second clause may participate. All other inputs take the full parser.
  let numbered: { before: string; after: string; operation: string } | undefined
  function parseShort(raw: string): Target[] {
    if (
      numbered &&
      raw.length === numbered.before.length + 10 + numbered.after.length &&
      raw.startsWith(numbered.before) &&
      raw.endsWith(numbered.after)
    ) {
      const id = raw.slice(numbered.before.length, numbered.before.length + 10)
      if (/^SC[0-9]{8}$/.test(id)) return [{ id, operation: numbered.operation }]
    }

    const result = parseTargets(raw)
    const target = result.length === 1 && result[0]
    if (target && target.operation && target.id) {
      const slot = /^([^0-9,。;!?.\n]*)(SC[0-9]{8})([^0-9,。;!?.\n]*[。!.]?)$/.exec(raw)
      if (slot && slot[2] === target.id)
        numbered = { before: slot[1], after: slot[3], operation: target.operation }
    }
    return result
  }

  const phrases = new Map<string, { raw: string; targets: Target[] }>()
  // Keep the first 15 phrases stable. Rotate the final slot so repeated
  // corrections late in a long conversation still share their parsing.
  let tail: string | undefined
  return (m: Message, position: number, prior?: string[]) => {
    const selected = new Set<string>()
    const seen = phrases.get(m.text)
    const raw = seen?.raw ?? normalizeOrderText(m.text)
    const short = m.text.length <= 180 && raw.length <= 180
    const targets = seen?.targets ?? (short ? parseShort(raw) : parseTargets(raw))
    if (!seen && short) {
      if (tail !== undefined) phrases.delete(tail)
      phrases.set(m.text, { raw, targets })
      if (phrases.size === 16) tail = m.text
    }
    const answer = prior && withdrawalAnswer(raw, [])
    if (!answer && !targets.length) return selected
    const rows = (owners ??= ownersFor(session))
    const add = ({ id, operation, alias }: Target, onlyPrior = false) => {
      for (const row of rows(id)) {
        if (row.at >= position || (id && row.orderId !== id) || (operation && operation !== row.operation))
          continue
        if (onlyPrior && !prior?.includes(row.intent.id)) continue
        if (alias && !row.intent.orderAttempt?.aliasTerms?.some((word) => alias.includes(word))) continue
        selected.add(row.intent.id)
      }
    }
    if (answer) add({ id: answer.id }, true)
    for (const target of targets) add(target)
    return selected
  }
}

export function possibleHumanWithdrawal(text: string, answer: boolean) {
  return cue.test(text) || (answer && /[0-9０-９]/.test(text))
}
