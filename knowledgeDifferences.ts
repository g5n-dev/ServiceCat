import { parseNumber } from './knowledgeNumber.ts'
import { citedSources, indexCases } from './ruleCases.ts'
import { buildTurns } from './turns.ts'
import type { State } from './shared.ts'
import type { OntologyNode } from './ontology.ts'
import type { Article, DocumentEntry, KnowledgeScope, LibraryView } from './knowledge.ts'

// Look for comparable quantities, not truth. Keep display strings verbatim.
// Months and working days have no fixed length in hours. Monetary values are
// compared as fen. Fractions below the precision of the field are skipped.
const quantities =
  /(?<![0-9０-９A-Za-z.．零〇一二两三四五六七八九十百\-−~～])(?<![0-9０-９][,，])([0-9０-９]{1,9}(?:[.．][0-9０-９]{1,2})?|[零〇一二两三四五六七八九十百]{1,6})[ \t　]{0,5}(个?工作日|个?自然日|小时|天|周|个月|年|元|[%％])/gu
function comparable(raw: string, unit: string) {
  const n = parseNumber(raw.normalize('NFKC'))
  if (n === undefined) return
  const hundredths = Math.round(n * 100)
  if (unit.endsWith('工作日')) return { kind: '工作日', value: hundredths }
  if (unit === '年' || unit === '个月') {
    if (unit === '年' && n >= 1000) return
    return { kind: '月数', value: hundredths * (unit === '年' ? 12 : 1) }
  }
  if (unit === '元') return { kind: '金额', value: hundredths }
  if (unit === '%' || unit === '％') return { kind: '百分比', value: hundredths }
  return { kind: '时长', value: hundredths * (unit === '周' ? 168 : unit === '小时' ? 1 : 24) }
}
const subjects =
  /保修|质保|退换货|退货|换货|退款|到账|发货|送达|运费|手续费|服务费|违约金|有效期|折扣|赔付|押金/g
function subject(text: string) {
  const key = text.match(subjects)?.at(-1)
  return key === '质保' ? '保修' : key
}
const normalized = (title: string) => title.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
// Only a terminal warranty phrase is interchangeable. Never remove
// punctuation, a model number, a tier or a part from the subject itself.
const warranty = /(?:保修|质保)(?:期限|期|时长)?$/u
function warrantyObject(title: string) {
  const head = normalized(title)
  const suffix = warranty.exec(head)
  if (!suffix) return ''
  const name = head.slice(0, suffix.index).trimEnd()
  if (
    !/[\p{L}\p{N}]/u.test(name) ||
    /^(?:本|该|此|所有|全部)?(?:产品|商品|设备|服务|通用|售后|标准|官方|默认|非?会员|平台|客户)$/u.test(name)
  )
    return ''
  return name
}
const titleKey = (title: string) => {
  const object = warrantyObject(title)
  return object ? object + '保修' : normalized(title)
}

// Compare the remaining wording literally instead of keeping a growing
// dictionary of places, tiers, eligibility exceptions and start dates.
const sentenceEnd = /[。！？!?\n；;]/u
const anyAmount = new RegExp(quantities.source, 'u')
const labelBefore = (s: string) =>
  s
    .trim()
    .replace(/[,:]$/u, '')
    .trimEnd()
    .replace(/[为是需]$/u, '')
    .trimEnd()
    .replace(warranty, '保修')
function standaloneFact(part: string) {
  const amount = anyAmount.exec(part)
  if (!amount || amount.index + amount[0].length !== part.length) return false
  const label = labelBefore(part.slice(0, amount.index))
  return subject(label) === label
}
function terms(text: string, index: number, end: number, field: string, object: string) {
  // Bound work per quantity, including punctuation-free imports. Never
  // silently drop a condition outside the window of a very long sentence.
  const limit = 128
  const before = text
    .slice(Math.max(0, index - limit), index)
    .split(sentenceEnd)
    .at(-1)!
  const after = text.slice(end, end + limit).split(sentenceEnd)[0]
  if ((index > limit && before.length === limit) || (end + limit < text.length && after.length === limit))
    return
  const left = normalized(before)
    .split(',')
    .map((s) => s.trim())
  const right = normalized(after)
    .split(',')
    .map((s) => s.trim())
  // A spending threshold belongs to the offer following the comma.
  if (
    /(?:满|达到|大于|小于|超过|低于|不足|[<>]=?)$/u.test(left.at(-1)!) &&
    right.slice(1).some(standaloneFact)
  )
    return false
  // Only an unqualified field + amount is a separate neighboring fact.
  // Keep fragments such as "会员，" and "，非会员除外" on the value.
  const head = labelBefore(left.filter((part, i) => i === left.length - 1 || !standaloneFact(part)).join(','))
  let prefix = field && head.endsWith(field) ? head.slice(0, -field.length).trimEnd() : head
  if (field === '保修' && object) {
    if (prefix === object || /^(?:本|该|此|这款)(?:产品|商品)$/u.test(prefix)) prefix = ''
    else if (prefix.endsWith(',' + object) || prefix.endsWith(':' + object))
      prefix = prefix.slice(0, -object.length)
  }
  prefix = prefix.replace(/[,:]$/u, '')
  const tail = right.filter((part, i) => i === 0 || !standaloneFact(part)).join(',')
  const suffix = field === '保修' && tail.replace(warranty, '保修') === '保修' ? '' : tail
  return prefix || suffix ? JSON.stringify([prefix, suffix]) : ''
}

type Quote = { before: string; amount: string; after: string; value: number }
type Live = Pick<DocumentEntry, 'id' | 'verifiedAt' | 'publishedAt' | 'freshnessAt' | 'modified'> & {
  scope: KnowledgeScope
  entityId: string
  liveRevision: string
  doc: Article
}
export type DifferenceEntry = Live & Quote
export type Difference = { key: string; title: string; field: string; kind: string; items: DifferenceEntry[] }
function facts(doc: Article) {
  const found = new Map<string, (Quote & { field: string; kind: string; context: string }) | null>()
  const topic = subject(doc.title) ?? ''
  const object = warrantyObject(doc.title)
  for (const match of doc.content.matchAll(quantities)) {
    const index = match.index
    const end = index + match[0].length
    const before = doc.content.slice(Math.max(0, index - 46), index)
    const after = doc.content.slice(end, end + 46)
    if (
      /^[\s]*[~～\-至到]\s*[0-9０-９一二三四五六七八九十]/u.test(after) ||
      /[0-9０-９一二三四五六七八九十](?:天|年|元|个月)?\s*[~～\-至到]\s*$/u.test(before)
    )
      continue
    const quantity = comparable(match[1], match[2])
    if (!quantity) continue
    const clause =
      before
        .replace(/[,，]\s*$/, '')
        .split(/[,，。！？!?\n；;]/)
        .at(-1) ?? ''
    const field = subject(clause) ?? topic
    const identity = field + '/' + quantity.kind
    const previous = found.get(identity)
    if (previous === null) continue
    const context = terms(doc.content, index, end, field, object)
    if (context === false) continue
    if (context === undefined) {
      found.set(identity, null)
    } else if (previous === undefined) {
      found.set(identity, {
        ...quantity,
        context,
        field,
        before: (index > 46 ? '…' : '') + before,
        amount: match[0],
        after: after + (end + 46 < doc.content.length ? '…' : ''),
      })
    } else if (previous.value !== quantity.value || previous.context !== context) {
      // One source may legitimately contain multiple tiers. No single value
      // can represent that document for this field.
      found.set(identity, null)
    }
  }
  return found
}

// One record per document and field, no pair cross-product. Yield between
// documents so the workbench can interrupt a scan on a workspace change.
export function* scanDifferences(library: LibraryView, scope: KnowledgeScope): Generator<void, Difference[]> {
  const topics = new Map<string, Live[]>()
  for (const side of [scope, scope === 'tenant' ? 'platform' : 'tenant'] as const) {
    for (const row of library[side]) {
      const { id, entityId, liveRevision, publishedAt, modified, verifiedAt, freshnessAt } = row
      if (!entityId || !liveRevision || !publishedAt) continue
      const doc = row.live ?? (modified ? undefined : row)
      if (!doc) continue
      const key = titleKey(doc.title)
      const list = topics.get(key) ?? []
      list.push({
        id,
        entityId,
        liveRevision,
        publishedAt,
        modified,
        verifiedAt,
        freshnessAt,
        scope: side,
        doc,
      })
      topics.set(key, list)
    }
  }
  const result: Difference[] = []
  for (const [topic, rows] of topics) {
    if (rows.length < 2 || rows[0].scope !== scope) continue
    const groups = new Map<string, Difference>()
    for (const row of rows) {
      for (const [fieldKey, fact] of facts(row.doc)) {
        if (!fact) continue
        const { context, ...quote } = fact
        // A warranty alias does not imply that fees or unrelated terms
        // in those articles are comparable across different titles.
        const title =
          quote.field === '保修' && quote.kind !== '金额' && quote.kind !== '百分比'
            ? topic
            : normalized(row.doc.title)
        const id = JSON.stringify([title, fieldKey, context])
        let group = groups.get(id)
        if (!group) {
          group = {
            // Keep the conditions out of the navigation key.
            key: JSON.stringify([title, context ? fieldKey + '/' + row.entityId : fieldKey]),
            title: row.doc.title,
            field: quote.field,
            kind: quote.kind,
            items: [],
          }
          groups.set(id, group)
        }
        group.items.push({ ...row, ...quote })
      }
      yield
    }
    for (const group of groups.values()) {
      if (group.items[0].scope === scope && group.items.some((x) => x.value !== group.items[0].value))
        result.push(group)
    }
  }
  return result
}

export type CitationCounts = { total: number; current: number; issues: number }
// Only while the comparison is open. Resolve the original turn in its own
// session. A document-level citation does not imply this exact field caused
// a review. Reuse the case browser's eligibility and deduplication rules.
export function countCitations(groups: Difference[], state: Pick<State, 'sessions' | 'tasks' | 'badCases'>) {
  const documents = new Map<string, OntologyNode>()
  for (const group of groups)
    for (const item of group.items) {
      if (!documents.has(item.entityId))
        documents.set(item.entityId, {
          id: item.entityId,
          ref: item.id,
          type: 'document',
          source: item.scope,
          name: item.doc.title,
          status: 'published',
          liveRevision: item.liveRevision,
        })
    }
  const tasks = state.tasks.filter(
    (t) =>
      t.capabilityId === 'knowledge.query' &&
      t.status === 'completed' &&
      citedSources(t.result).some((ref) => ref?.entityId && documents.has(ref.entityId)),
  )
  const ids = new Set(tasks.map((t) => t.sessionId))
  const sessions = state.sessions.filter((s) => ids.has(s.id))
  const turns = buildTurns({ sessions, tasks, badCases: state.badCases, events: [] })
  const { citations } = indexCases(turns, { nodes: [...documents.values()], edges: [], truncated: false })
  const counts = new Map<string, CitationCounts>()
  for (const [entity, rows] of citations) {
    const data = { total: rows.size, current: 0, issues: 0 }
    for (const [turn, versions] of rows) {
      if (versions.has(documents.get(entity)!.liveRevision!)) data.current++
      if (turn.issue) data.issues++
    }
    counts.set(entity, data)
  }
  return counts
}
