import type { CustomerContext, EvidenceCheck, Match, KnowledgeReference } from '../knowledge.ts'
import { defaultMeaning, productApplies, type Meaning } from './knowledgeEntities.ts'
import { checkEvidence } from './knowledgeEvidence.ts'
import { knowledgeTopic, requiresSemanticReview, rejectedTopic } from './knowledgeQuery.ts'

// Independent service questions, not individual search tokens. Keep a return
// shipping fee together, for example, even though it mentions returns too.
const facets: [string, RegExp][] = [
  ['运费', /运费|包邮|免邮|邮费/],
  ['退款', /退款|退钱|退回原账户/],
  ['保修', /保修|质保/],
  ['换货', /换货|换新/],
  ['退货', /退货|退换/],
  ['配送', /配送|送达|派送/],
  ['发货', /发货|发出/],
  ['发票', /开票|发票/],
  ['营业时间', /工作时间|营业时间|营业时段/],
  ['积分', /积分/],
  ['手续费', /手续费|服务费/],
  ['押金', /押金/],
]
const maxTopics = 4
const maxHits = 8
const boundary = /[，,。；;！？!?、]|另外|同时|顺便|以及|还有|并且|和|与/
const tier =
  /非会员|普通会员|黄金会员|白金会员|钻石会员|会员(?!续签|续约|升级|注册|续费|申请|开通|资格|中心)|非vip|vip/gi
const time = /多久|几天|多长时间|多少天|时限|几个月|几年|几小时/
const duration =
  /[\d一二三四五六七八九十两]+\s*(?:个?工作日|个?自然日|日|天|个?月|年|小时|分钟|周)|当天|实时|即时|永久|终身/
type Topic = { text: string; label: string; pattern: Pick<RegExp, 'test'> }
type Subject = (clause: string) => string | undefined
function questions(query: string, subject?: Subject) {
  const parts = query.normalize('NFKC').slice(0, 500).split(boundary)
  const topics: Topic[] = []
  const compound = parts.some((p, i) => i > 0 && p.trim())
  let subjectBudget = 16
  for (const part of parts) {
    const text = part.trim()
    if (!text || rejectedTopic.test(text)) continue
    const facet = facets.find(([, re]) => re.test(text))
    if (topics.some((t) => t.text === text)) continue
    const name = !facet && compound && text.length >= 2 && subjectBudget-- > 0 && subject?.(text)
    if (name) {
      const key = name.normalize('NFKC').toLowerCase()
      topics.push({
        text,
        label: name,
        pattern: { test: (part) => part.normalize('NFKC').toLowerCase().includes(key) },
      })
      if (topics.length > maxTopics) break
      continue
    }
    if (!facet && !/怎么|何时|如何|谁来|哪里|几时|为什么|多少|多久|哪些|什么|是否|能否|可以.+吗/.test(text))
      continue
    const [label, pattern] = facet ?? ['其他问题', /(?!)/]
    topics.push({ text, label, pattern })
    if (topics.length > maxTopics) break
  }
  return topics.some((t) => t.label !== '其他问题') ? topics : []
}
export function compoundPolicy(query: string, subject?: Subject) {
  return boundary.test(query) && questions(query, subject).length > 1
}
function inScope(meaning: Meaning, hit: Match) {
  if (!meaning.products.length && !/会员|vip/i.test(meaning.query)) return true
  const source = hit.passage.normalize('NFKC').toLowerCase()
  // A product in the title cannot make a different product in the
  // quoted text applicable. A reply must carry its own product qualifier.
  if (!productApplies(meaning.products, source)) return false
  const requested = meaning.query.toLowerCase().match(tier)
  if (!requested) return true
  const candidates = source.match(tier)
  if (candidates)
    return (
      requested.every((code) => candidates.includes(code)) &&
      candidates.every((code) => requested.includes(code))
    )
  // A generic membership noun can be an article name (e.g. 会员积分).
  // Never fall back to a title for a tier or against a stated restriction.
  const title = hit.title.normalize('NFKC').trim()
  return (
    requested.every((code) => code === '会员') &&
    title.startsWith('会员') &&
    title.length > 2 &&
    meaning.query.includes(title)
  )
}
// Conditions and values have to occur in the same sentence as their
// subject. A shipping estimate must not fill a missing refund deadline.
function addresses(topic: Topic, passage: string, meaning: Meaning) {
  for (const part of passage.split(/[。！？；;\n]/)) {
    if (!topic.pattern.test(part)) continue
    if (meaning.products.length && !productApplies(meaning.products, part.normalize('NFKC'))) continue
    if (time.test(topic.text) && !duration.test(part)) continue
    if (
      /原路|退到哪|退回哪|退款方式/.test(topic.text) &&
      !/原路|账户|账号|银行卡|钱包|余额|支付渠道/.test(part)
    )
      continue
    if (
      /哪些材料|什么材料/.test(topic.text) &&
      !/提交|携带|提供|出示|上传|凭证|申请书|证明|资料|无需/.test(part)
    )
      continue
    if (/哪里办理|在哪办/.test(topic.text) && !/办理|网点|柜台|营业厅|门店|线上|线下/.test(part)) continue
    if (
      topic.label === '运费' &&
      /承担|谁付|谁出/.test(topic.text) &&
      !/承担|支付|负责|自理|到付|免邮|包邮|免运费/.test(part)
    )
      continue
    if (
      topic.label === '发票' &&
      /怎么|如何|流程/.test(topic.text) &&
      !/开具|申请|提交|填写|选择|点击|进入|无法|不支持/.test(part)
    )
      continue
    if (/多少钱|多少元|金额/.test(topic.text) && !/元|￥|¥|免费/.test(part)) continue
    return true
  }
  return false
}
const same = (a: Match, b: Match) =>
  a.scope === b.scope &&
  a.id === b.id &&
  a.liveRevision === b.liveRevision &&
  a.location?.start === b.location?.start &&
  a.passage === b.passage
type Row = CustomerContext['topics'][number]
type Inspect = (text: string) => { hits: Match[]; paused: boolean }

// Keep the per-question leaders and their competing evidence before filling
// the remaining display slots. A graph edge helps discovery, never proves a fact.
export function customerContext(
  query: string,
  primary: Match[],
  inspect: Inspect,
  answer?: string,
  paused = false,
  meaning = defaultMeaning(knowledgeTopic(query)),
  subject?: Subject,
) {
  const topics = questions(query, subject)
  const multiple = topics.length > 1
  let truncated = topics.length > maxTopics || (!multiple && !!primary[0]?.retrieval?.exactOverflow)
  const hits: Match[] = []
  const selected: Match[] = []
  const rows: Row[] = []
  const alternatives: Match[] = []
  let reason: EvidenceCheck['reason'] = meaning.ambiguous ? 'ambiguous' : undefined
  function add(hit: Match) {
    const old = hits.find((h) => same(h, hit))
    if (old) return old
    if (hits.length === maxHits) return
    // Both lookups may have found this exact source independently. Retain
    // the original cross-document path even if the facet match was lexical.
    if (!hit.retrieval?.graph && hit.retrieval) {
      const graph = primary.find((h) => same(h, hit))?.retrieval?.graph
      if (graph) hit = { ...hit, retrieval: { ...hit.retrieval, graph } }
    }
    hits.push(hit)
    return hit
  }
  if (multiple && !truncated) {
    for (const topic of topics) {
      const part = inspect(topic.text)
      const first = part.hits[0]
      if (first?.retrieval?.exactOverflow) truncated = true
      const hit = first && add(first)
      const ambiguous = requiresSemanticReview(part.hits)
      const unsuitable = hit && !inScope(meaning, hit)
      const complete = hit && addresses(topic, hit.passage, meaning)
      const status: Row['status'] =
        part.paused || ambiguous || unsuitable || hit?.location?.partial
          ? 'review'
          : complete
            ? 'covered'
            : 'missing'
      if (hit && status === 'covered' && !selected.includes(hit)) selected.push(hit)
      if (status === 'review')
        reason ??= part.paused ? 'paused' : ambiguous ? 'ambiguous' : unsuitable ? 'scope' : 'partial'
      rows.push({ label: topic.label, hits: [], status })
      for (const other of part.hits.slice(1)) if (topic.pattern.test(other.passage)) alternatives.push(other)
    }
    for (const other of [
      ...alternatives,
      ...primary.filter((h) => topics.some((t) => t.pattern.test(h.passage))),
    ]) {
      if (!add(other)) truncated = true
    }
  }
  for (const h of primary) add(h)
  const first = hits[0]
  if (!multiple && first) selected.push(first)
  if (!multiple && requiresSemanticReview(primary)) reason = 'ambiguous'
  if (!multiple && first && !inScope(meaning, first)) reason = 'scope'
  if (
    !multiple &&
    first &&
    meaning.products.length &&
    topics.some((t) => !addresses(t, first.passage, meaning))
  )
    reason = 'scope'
  if (first?.location?.partial) reason = 'partial'
  // Distinct model IDs or membership tiers cannot be implicitly merged.
  if (meaning.ambiguous) reason = 'ambiguous'
  if (paused && (multiple || !first)) reason = 'paused'
  if (truncated) reason = 'coverage'
  // A published tenant override supersedes only the same platform key.
  // Keep the platform row visible, but never treat it as applicable evidence.
  const shadowed = (h: Match) =>
    h.scope === 'platform' && hits.some((t) => t.scope === 'tenant' && t.id === h.id)
  const proposal = selected.map((h) => h.passage).join('\n')
  const excluded = new Set(hits.filter((h) => shadowed(h) || !inScope(meaning, h)))
  const audit = (text: string) => checkEvidence(text, hits, false, (h) => excluded.has(h))
  const self = audit(proposal)
  const evidence = answer && answer !== proposal ? audit(answer) : self
  for (const [i, topic] of topics.slice(0, maxTopics).entries()) {
    const row = rows[i] ?? { label: topic.label, hits: [], status: 'missing' }
    for (const [k, h] of hits.entries()) {
      if (!excluded.has(h) && !h.location?.partial && addresses(topic, h.passage, meaning)) row.hits.push(k)
    }
    if (!multiple) row.status = reason ? 'review' : row.hits.length ? 'covered' : 'missing'
    if (row.status === 'missing' && row.hits.length) row.status = 'review'
    if (meaning.ambiguous || truncated || (row.status === 'covered' && !row.hits.length))
      row.status = 'review'
    if (self.claims.some((c) => c.status === 'conflict' && topic.pattern.test(c.text)))
      row.status = 'conflict'
    rows[i] = row
  }
  const covered = rows.filter((r) => r.status === 'covered').length
  const context: CustomerContext = {
    topics: rows,
    covered,
    total: rows.length,
    expanded: hits.filter((h) => !primary.some((x) => same(x, h))).length,
    truncated,
    ...(meaning.entities.length && { entities: meaning.entities }),
  }
  if (
    multiple &&
    (covered !== rows.length || selected.some((h) => h.scope !== first?.scope) || proposal.length > 2000)
  )
    reason ??= 'coverage'
  if (
    answer &&
    rows.length &&
    (covered !== rows.length || topics.some((t) => !addresses(t, answer, meaning)))
  )
    reason ??= 'coverage'
  if (reason && evidence.verdict !== 'conflict') {
    evidence.reason = reason
    evidence.verdict = 'review'
  }
  return { hits, context, evidence, proposal, selected, multiple }
}

// Revision-bound operational evidence. Never store article bodies twice.
function reference({
  scope,
  id,
  title,
  entityId,
  liveRevision,
  location,
  retrieval,
}: Match): KnowledgeReference {
  return {
    scope,
    id,
    title,
    entityId,
    liveRevision,
    ...(location && {
      paragraph: location.paragraph,
      headings: location.headings,
      start: location.start,
      end: location.end,
    }),
    ...(retrieval?.graph && { graph: retrieval.graph }),
  }
}

// Match the single newline used to join unmodified published passages.
export function references(sources: readonly Match[]) {
  let cursor = 0
  return sources.map((source) => {
    const answerStart = cursor,
      answerEnd = cursor + source.passage.length
    cursor = answerEnd + 1
    return { ...reference(source), answerStart, answerEnd }
  })
}
