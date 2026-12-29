import type { OntologyNode } from '../ontology'
import type { Message } from '../conversation'
import type { Intent } from '../routing'
import { fold, tokens, publicCode } from './dialogueCodes.ts'

export type Mention = Pick<OntologyNode, 'id' | 'type' | 'name' | 'identifier'>
export type Span = {
  start: number
  end: number
  fields: { name: string; intent: Intent }[]
  mentions: Mention[]
  code?: boolean
}
export const slotLabels: Record<string, string> = {
  orderId: '订单号',
  address: '地址',
  order_time: '时间',
  shipping_status: '发货状态',
  trackingNumber: '运单号',
  phone: '手机号',
  product: '产品',
}
export const slotLabel = (key: string) => (Object.hasOwn(slotLabels, key) ? slotLabels[key] : key)

// Some built-in order plans share the full utterance, including both
// fields. Keep the whole trace, but focus the relevant field by default.
// A real condition or outstanding clarification always wins.
export function primaryOrderField(intent?: Intent, capability = intent?.capabilityId) {
  if (!intent || intent.missingSlot || !intent.entities.orderId || !intent.entities.address) return
  const kind = capability ?? intent.type
  if (kind === 'order.address') return 'address'
  if (['order.query', 'logistics.query', 'order.cancel', 'order.refund'].includes(kind)) return 'orderId'
}

// Match literal mentions only. Never compile a tenant string as a regex.
type Branch = { next: Map<string, Branch>; hits?: Mention[] }
const branch = (): Branch => ({ next: new Map() })
export function mentionIndex(nodes: Mention[]) {
  const root = branch()
  const identifiers = new Map<number, Mention[]>()
  for (const node of nodes) {
    const term = fold(node.name.trim())
    if (term.length > 1 && term.length <= 80) {
      let at = root
      for (let i = 0; i < term.length; i++) {
        if (!at.next.has(term[i])) at.next.set(term[i], branch())
        at = at.next.get(term[i])!
      }
      ;(at.hits ??= []).push(node)
    }
    if (node.identifier) {
      const len = node.identifier.prefix.length + node.identifier.digits
      if (!identifiers.has(len)) identifiers.set(len, [])
      identifiers.get(len)!.push(node)
    }
  }
  return { root, identifiers }
}

const word = (c?: string) => !!c && /[a-z0-9_]/.test(c)
const bounded = (text: string, a: number, b: number) =>
  !(word(text[a]) && word(text[a - 1])) && !(word(text[b - 1]) && word(text[b]))
// A priority queue can run an order out of speech order. Only reorder the
// selector for independent requests with one unambiguous mention per order.
// Never reorder the planner's array or the sequence of historical receipts.
export function spokenOrders(intents: Intent[], text?: string) {
  if (!text || intents.length < 2 || intents.some((i) => i.parentIntentId || !i.entities.orderId))
    return intents
  const rows: Intent[] = []
  for (const span of entitySpans(text, intents)) {
    const orders = span.fields.filter((f) => f.name === 'orderId')
    if (orders.length > 1) return intents
    if (orders.length) rows.push(orders[0].intent)
  }
  return rows.length === intents.length && new Set(rows).size === rows.length ? rows : intents
}

// The range is a recorded clue, not a new classification. Never rescan
// old messages against a rule dictionary that may have changed.
export function mentionRange(message: Message, actor: string) {
  const found = message.role === 'user' && message.caseInfo?.registrations?.find((r) => r.intentId === actor)
  const range = found && found.range
  if (!range || !Array.isArray(range) || range.length !== 2) return
  const [from, to] = range
  if (
    Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from >= 0 &&
    to > from &&
    to <= message.text.length
  )
    return range
}

const empty = mentionIndex([])
export function entitySpans(text: string, intents: Intent[] = [], index = empty) {
  const source = fold(text)
  const hits = new Map<number, Span>()
  function match(start: number, end: number) {
    const old = hits.get(start)
    if (old && old.end >= end) return old.end === end ? old : undefined
    const hit: Span = { start, end, fields: [], mentions: [] }
    hits.set(start, hit)
    return hit
  }
  for (const intent of intents) {
    for (const [key, value] of Object.entries(intent.entities)) {
      if (typeof value !== 'string' || !value || value.length > source.length) continue
      const needle = fold(value)
      let start = source.indexOf(needle)
      while (start >= 0) {
        const end = start + needle.length
        if (bounded(source, start, end)) match(start, end)?.fields.push({ name: key, intent })
        start = source.indexOf(needle, end)
      }
    }
  }
  for (const m of tokens(source)) {
    const value = m[0]
    const candidates = index.identifiers
      .get(value.length)
      ?.filter(
        ({ identifier: rule }) =>
          rule &&
          value.startsWith(rule.prefix.toLowerCase()) &&
          /^\d+$/.test(value.slice(rule.prefix.length)),
      )
    if (!candidates?.length && !publicCode(value)) continue
    const span = match(m.index, m.index + value.length)
    if (span) {
      span.code = true
      if (candidates) span.mentions.push(...candidates)
    }
  }
  // Prefer a linked slot or whole identifier over overlapping dictionary
  // terms, then the longest term at this offset. Bound interactive elements.
  const protectedSpans = [...hits.values()].sort((a, b) => a.start - b.start)
  const result: Span[] = []
  let next = 0
  for (let start = 0; start < source.length && result.length < 48;) {
    while (protectedSpans[next]?.start < start) next++
    const reserved = protectedSpans[next]
    const limit = reserved?.start === start ? reserved.end : (reserved?.start ?? source.length)
    let node: Branch | undefined = index.root
    for (let end = start; end < limit; end++) {
      node = node.next.get(source[end])
      if (!node) break
      if (node.hits && bounded(source, start, end + 1)) {
        const hit = match(start, end + 1)
        if (hit)
          for (const n of node.hits)
            if (!hit.mentions.some((entry) => entry.id === n.id)) hit.mentions.push(n)
      }
    }
    const current = hits.get(start)
    if (current) result.push(current)
    start = current?.end ?? start + 1
  }
  return result
}
