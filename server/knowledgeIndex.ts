import type { Article, KnowledgeScope, Match } from '../knowledge.ts'
import { semanticIndex, type EmbeddingHit } from './knowledgeEmbedding.ts'
import { pauseCopies } from './knowledgeCopies.ts'
import { knowledgeTopic, normalize, terms, type PauseCheck } from './knowledgeQuery.ts'

const stop = new Set([
  '可以',
  '请问',
  '你好',
  '如何',
  '什么',
  '一个',
  '有没',
  '没有',
  '怎么',
  '么办',
  '一下',
  '多少',
  '需要',
  '帮我',
  '在哪',
  '是否',
  '多久',
  '我想',
  '想问',
  '请帮',
  '能否',
  '的时',
  '时候',
  '我的',
  '办理',
  '我们',
  '咨询',
  '规定',
])
// Titles, keywords, bodies and query terms are already normalized.
function words(text: string) {
  const pairs = new Set<string>()
  for (let i = 0; i < text.length - 1; i++) {
    const term = text.slice(i, i + 2)
    if (!stop.has(term)) pairs.add(term)
  }
  return pairs
}
export type Publication = {
  publishedAt: number
  freshnessAt: number
  verifiedAt?: number
  liveRevision?: string
}
type Segment = Publication & {
  // Query-local integer counters. An index is synchronous and owned by one
  // isolate. No query text or hit collections survive a lookup.
  epoch: number
  overlap: number
  sourceUpdatedAt?: number
  reviewAfterDays: number
  pauseAt?: number
  entityId: string
  id: string
  title: string
  header: string
  labels: string[]
  passage: string
  body: string
}
export function rank(match: Match) {
  return match.rankScore ?? match.score
}
function segmentWords(item: Segment) {
  // A title's last character and the next keyword's first never form a term.
  const result = words(item.body)
  for (const field of item.labels) for (const key of words(field)) result.add(key)
  return result
}
// Index only published text. Intersections use postings lists so a new message
// need not scan the corpus, and no request can pass an arbitrary tenant id.
export function makeIndex(scope: KnowledgeScope, embeddings?: unknown) {
  const semantic = semanticIndex<Segment>(embeddings)
  const postings = new Map<string, Set<Segment>>()
  const chunks = new Map<string, Segment[]>()
  const copies = pauseCopies()
  let epoch = 0
  function index(entityId: string, doc?: Article, publication?: Publication) {
    const previous = chunks.get(entityId)
    if (previous?.length) semantic.remove(previous[0], previous[0].labels)
    for (const old of previous || []) {
      for (const term of segmentWords(old)) {
        const list = postings.get(term)
        list?.delete(old)
        if (!list?.size) postings.delete(term)
      }
    }
    chunks.delete(entityId)
    copies.remove(entityId)
    if (!doc || !publication) return
    const reviewAfterDays = doc.reviewAfterDays ?? 90
    const pauseAt = doc.pauseWhenDue ? publication.freshnessAt + reviewAfterDays * 86400000 : undefined
    if (pauseAt !== undefined) copies.add(entityId, doc.content, pauseAt)
    const header = normalize(doc.title)
    const labels = [header, ...doc.keywords.map(normalize)]
    const parts: Segment[] = []
    for (const para of doc.content.split(/\n\s*\n/)) {
      for (let at = 0; at < para.length; at += 620) {
        const passage = para.slice(at, at + 680).trim()
        if (!passage) continue
        const item = {
          ...publication,
          epoch: 0,
          overlap: 0,
          sourceUpdatedAt: doc.sourceUpdatedAt,
          reviewAfterDays,
          pauseAt,
          entityId,
          id: doc.id,
          title: doc.title,
          header,
          labels,
          passage,
          body: normalize(passage),
        }
        parts.push(item)
        for (const term of segmentWords(item)) {
          let list = postings.get(term)
          if (!list) postings.set(term, (list = new Set()))
          list.add(item)
        }
        if (at + 680 >= para.length) break
      }
    }
    chunks.set(entityId, parts)
    if (parts.length) semantic.add(parts[0], labels)
  }
  function search(
    raw: string,
    now = Date.now(),
    paused?: PauseCheck,
    // Legacy callers pass true for exact-label lookup and false for lexical.
    mode: boolean | 'hybrid' | 'lexical' | 'alias' | 'semantic' | { ids: readonly string[] } = 'hybrid',
    limit = 5,
  ): Match[] {
    const best: Match[] = []
    const check = paused ?? (mode === 'hybrid' ? { found: false } : undefined)
    // All recall paths must pass through identical publication, expiry,
    // per-document deduplication, freshness and tenant checks.
    function admit(item: Segment, score: number, semanticHit?: EmbeddingHit) {
      if (item.pauseAt !== undefined && now >= item.pauseAt) {
        // Only count documents that would qualify on relevance. Neither their
        // text nor their score can enter the eligible set or consume a slot.
        if (!check) return
        if ('found' in check) {
          check.found = true
          return
        }
        const key = scope + '/' + item.id
        if (!check.has(key))
          check.set(key, {
            id: item.id,
            scope,
            title: item.title,
            entityId: item.entityId,
            liveRevision: item.liveRevision,
            freshnessAt: item.freshnessAt,
            reviewAfterDays: item.reviewAfterDays,
            freshnessDays: Math.floor((now - item.freshnessAt) / 86400000),
          })
        return
      }
      // Admission and passage selection depend only on relevance. A missed
      // review costs two points per cycle, capped below the local preference.
      const freshnessDays = Math.max(0, Math.floor((now - item.freshnessAt) / 86400000))
      const freshnessPenalty = Math.min(6, 2 * Math.floor(freshnessDays / item.reviewAfterDays))
      const rankScore = score - freshnessPenalty + (scope === 'tenant' ? 12 : 0)
      const last = best[limit - 1]
      if (last && rankScore < rank(last)) return
      const previous = best.findIndex((m) => m.id === item.id)
      if (previous >= 0 && best[previous].score >= score) return
      if (previous >= 0) best.splice(previous, 1)
      let slot = best.length
      while (slot > 0) {
        const prior = best[slot - 1]
        if ((rank(prior) - rankScore || prior.score - score || item.id.localeCompare(prior.id)) >= 0) break
        slot--
      }
      if (slot === limit) return
      best.splice(slot, 0, {
        id: item.id,
        entityId: item.entityId,
        liveRevision: item.liveRevision,
        scope,
        title: item.title,
        passage: item.passage,
        score,
        ...(semanticHit && { semantic: semanticHit }),
        publishedAt: item.publishedAt,
        verifiedAt: item.verifiedAt,
        sourceUpdatedAt: item.sourceUpdatedAt,
        reviewAfterDays: item.reviewAfterDays,
        freshnessAt: item.freshnessAt,
        freshnessDays,
        freshnessPenalty,
        rankScore,
      })
      if (best.length > limit) best.pop()
    }

    function recall() {
      if (typeof mode === 'object') {
        for (const id of mode.ids) {
          const first = chunks.get(id)?.[0]
          if (first) admit(first, 48)
        }
      } else for (const [first, hit] of semantic.search(raw)) admit(first, Math.round(70 * hit.cosine), hit)
      // The title or keyword selected a document. Resolve its best passage
      // only after ranking, never scanning paused documents or dropped hits.
      let keys: Set<string> | undefined
      for (const match of best) {
        const parts = chunks.get(match.entityId!)!
        if (parts.length < 2) continue
        keys ??= words(terms(knowledgeTopic(raw), true))
        let bestOverlap = 0
        for (const part of parts) {
          let overlap = 0
          for (const key of keys) if (part.body.includes(key)) overlap++
          if (overlap > bestOverlap) {
            bestOverlap = overlap
            match.passage = part.passage
          }
        }
      }
      return best
    }
    if (!chunks.size) return best
    if (mode === 'semantic' || typeof mode === 'object') return recall()
    const exactLabel = mode === 'alias' || mode === true
    const topic = knowledgeTopic(raw)
    const full = normalize(topic)
    const text = exactLabel ? full : terms(topic)
    const keys = words(text)
    const hits: Segment[] = []
    const scan = ++epoch
    for (const term of keys) {
      const list = postings.get(term)
      if (list)
        for (const item of list) {
          // Evaluate against the request clock even when the index has not
          // changed. The normal path never scores or ranks an expired passage.
          if (!check && item.pauseAt !== undefined && now >= item.pauseAt) continue
          if (item.epoch !== scan) {
            hits.push(item)
            item.epoch = scan
            item.overlap = 1
          } else item.overlap++
        }
    }
    const first = text.slice(0, 2)
    for (const item of hits) {
      const overlap = item.overlap
      if (exactLabel && !item.labels.includes(text)) continue
      let phrase = 0
      for (const k of item.labels)
        if (k.length >= 2 && k.length > phrase && (full.includes(k) || text.includes(k))) phrase = k.length
      const coverage = overlap / keys.size
      const subject = item.body.includes(first) || item.labels.some((k) => k.includes(first))
      // A shared suffix such as 保修 in 手机保修 and 耳机保修 is insufficient.
      if (text.length >= 4 && !subject && phrase < 3 && coverage < 1) continue
      if (phrase < 3 && text.length > 2 && (overlap < 2 || coverage < 0.42)) continue
      let title = 0
      for (const key of keys) if (item.header.includes(key) && ++title === 3) break
      if (text.length === 2 && !phrase && !title) continue
      const score = Math.min(
        100,
        Math.round(
          (phrase ? 30 : 0) + Math.min(title * 8, 24) + 36 * coverage + (item.body.includes(text) ? 10 : 0),
        ),
      )
      admit(item, score)
    }
    if (mode === 'hybrid' && !best.length && check && !('found' in check ? check.found : check.size))
      return recall()
    return best
  }
  function isCurrent(entityId: string, revision: string, now: number) {
    const first = chunks.get(entityId)?.[0]
    return first?.liveRevision === revision && (first.pauseAt === undefined || first.pauseAt > now)
  }
  return {
    index,
    search,
    has: (id: string) => chunks.has(id),
    exact: (id: string, subject: string) => chunks.get(id)?.[0]?.labels.includes(subject) ?? false,
    semanticStatus: semantic.status,
    hasVectors: semantic.ready,
    filterCopies: copies.filter,
    unrestricted: copies.unrestricted,
    isCurrent,
  }
}
