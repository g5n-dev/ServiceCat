import type { Article, KnowledgeScope, Match } from '../knowledge.ts'
import { semanticIndex, type EmbeddingHit } from './knowledgeEmbedding.ts'
import type { feeEvidence } from './feeEvidence.ts'
import { pauseCopies } from './knowledgeCopies.ts'
import { knowledgeTopic, normalize, serviceFeeText, terms, type PauseCheck } from './knowledgeQuery.ts'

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
  feePartial: boolean
  serviceFee: boolean
  location: NonNullable<Match['location']>
  body: string
}
const noHeadings: string[] = []
type Section = { from: number; until: number; headings: string[]; clipped: boolean }
// Stream heading changes in source order. The indexer only needs its current
// path and one lookahead, even for an article containing thousands of titles.
function* outline(content: string): Generator<Section, undefined> {
  let cursor = 0,
    fence = ''
  const levels: string[] = []
  let section: Section | undefined
  while (cursor < content.length) {
    const offset = cursor
    const end = content.indexOf('\n', cursor)
    const line = content.slice(cursor, end < 0 ? content.length : end).trimEnd()
    cursor = end < 0 ? content.length : end + 1
    if (!line) continue
    const mark = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)
    if (fence) {
      if (mark?.[1].startsWith(fence) && mark[0].length === line.length) fence = ''
      continue
    }
    if (mark) {
      fence = mark[1]
      continue
    }
    const hash = /^ {0,3}(#{1,6})[ \t]+/.exec(line)
    let level = hash?.[1].length
    let title = hash ? line.slice(hash[0].length, hash[0].length + 97) : line.trim()
    if (hash && title.length <= 96) title = title.replace(/[ \t]+#+$/, '')
    if (!level && title.length <= 96) {
      const chapter = /^第[一二三四五六七八九十百零〇\d]{1,8}([章节篇])/.exec(title)
      if (chapter) level = chapter[1] === '节' ? 2 : 1
      else if (/^【[^【】]+】$/.test(title)) {
        level = 1
        title = title.slice(1, -1).trim()
      } else if (content[cursor] === '=' || content[cursor] === '-') {
        const next = content.indexOf('\n', cursor)
        const underline = content.slice(cursor, next < 0 ? content.length : next).trimEnd()
        if (/^(=+|-+)$/.test(underline)) {
          level = underline[0] === '=' ? 1 : 2
          cursor = next < 0 ? content.length : next + 1
        }
      }
    }
    if (!level || !title) continue
    if (section && section.until !== offset) {
      yield section
      section = undefined
    }
    levels.length = level - 1
    levels.push(title)
    section = {
      from: section?.from ?? offset,
      until: cursor,
      headings: levels.filter(Boolean).map((name) => name.slice(0, 96).replace(/[\uD800-\uDBFF]$/, '')),
      clipped: levels.some((name) => name.length > 96),
    }
  }
  if (section) yield section
}

// An overlap does not prove that an individual passage is safe to cite.
// Spaces and numeric decimal points alone cannot close a sentence.
function completeBefore(content: string, at: number) {
  const left = content.slice(Math.max(0, at - 64), at).trimEnd()
  return (
    /[。！？!?；;][”’」』"')）]*$/.test(left) ||
    (left.endsWith('.') && /\s/.test(content[at - 1] + content[at]))
  )
}
function location(item: Segment): NonNullable<Match['location']> {
  const { start, end, paragraph, partial, headings } = item.location
  return { start, end, paragraph, partial, headings: headings.slice() }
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
    const { content } = doc
    // Separate headings and exceptions can constrain a price in another
    // paragraph. Do not quote a partial section as an unqualified fee.
    const paragraphs = content.split(/\n\s*\n/).filter((p) => p.trim())
    const feePartial =
      paragraphs.some((p) => p.length > 680) ||
      (paragraphs.length > 1 &&
        paragraphs.some((p) => !/费|\bfees?\b/i.test(p) || /除外|不适用|例外|除非/.test(p)))
    const feeTitle = serviceFeeText(doc.title)
    const path = content.includes('\n') ? outline(content) : undefined
    let section: Section | undefined
    let following = path?.next().value
    const breaks = /\n\s*\n/g
    let from = 0,
      paragraph = 0
    while (from < content.length) {
      const next = breaks.exec(content)
      const base = from
      const para = content.slice(base, next?.index)
      from = next ? breaks.lastIndex : content.length
      if (!para.trim()) continue
      paragraph++
      const first = base + para.length - para.trimStart().length
      const last = base + para.trimEnd().length
      // Preserve the original 680/620 passage windows, including overlap.
      // Do not separate the UTF-16 halves of a Unicode code point.
      for (let at = 0; at < para.length; at += 620) {
        const lo = at && /[\uDC00-\uDFFF]/.test(para[at]) ? at + 1 : at
        const hi = /[\uDC00-\uDFFF]/.test(para[at + 680]) ? at + 679 : at + 680
        const raw = para.slice(lo, hi)
        const passage = raw.trim()
        if (!passage) continue
        const start = base + lo + raw.length - raw.trimStart().length
        const end = start + passage.length
        while (following && following.from <= start) {
          section = following
          following = path?.next().value
        }
        // Preserve lexical passage selection. A mixed or shortened heading
        // scope cannot support a claim about just one policy on its own.
        const partial =
          !!section?.clipped ||
          !!(following && following.from < end) ||
          (start > first && !completeBefore(content, start)) ||
          (end < last && !completeBefore(content, end))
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
          feePartial,
          serviceFee: feeTitle || serviceFeeText(passage),
          location: { start, end, paragraph, partial, headings: section?.headings ?? noHeadings },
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
    omitted?: (cosine: number, passage?: string) => void,
    fee?: ReturnType<typeof feeEvidence>,
  ): Match[] {
    const best: Match[] = []
    let labels: Match[] | undefined
    const check = paused ?? (mode === 'hybrid' ? { found: false } : undefined)
    // All recall paths must pass through identical publication, expiry,
    // per-document deduplication, freshness and tenant checks.
    function admit(item: Segment, score: number, semanticHit?: EmbeddingHit, target = best) {
      if (!fee && item.serviceFee) return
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
      const last = target[limit - 1]
      // Broad headings often leave thousands of ties. Discard a losing
      // document before the per-passage duplicate search or insertion walk.
      if (last && (rank(last) - rankScore || last.score - score || item.id.localeCompare(last.id)) >= 0)
        return
      const previous = target.findIndex((m) => m.id === item.id)
      if (previous >= 0 && target[previous].score >= score) return
      if (previous >= 0) target.splice(previous, 1)
      let slot = target.length
      while (slot > 0) {
        const prior = target[slot - 1]
        if ((rank(prior) - rankScore || prior.score - score || item.id.localeCompare(prior.id)) >= 0) break
        slot--
      }
      if (slot === limit) return
      target.splice(slot, 0, {
        id: item.id,
        entityId: item.entityId,
        liveRevision: item.liveRevision,
        scope,
        title: item.title,
        passage: item.passage,
        location: location(item),
        score,
        ...(semanticHit && { semantic: semanticHit }),
        publishedAt: item.publishedAt,
        verifiedAt: item.verifiedAt,
        sourceUpdatedAt: item.sourceUpdatedAt,
        reviewAfterDays: item.reviewAfterDays,
        freshnessAt: item.freshnessAt,
        freshnessDays,
        freshnessPenalty,
        ...(item.pauseAt !== undefined && { pauseAt: item.pauseAt }),
        rankScore,
      })
      if (target.length > limit) target.pop()
    }

    function recall() {
      if (typeof mode === 'object') {
        for (const id of mode.ids) {
          const first = chunks.get(id)?.[0]
          if (first) admit(first, 48)
        }
      } else {
        const matches = semantic.search(raw)
        for (const [first, hit] of matches) admit(first, Math.round(70 * hit.cosine), hit)
        // Keep the candidate list bounded even when one label has many
        // publications. A discarded neighbour can still block an unsafe guess.
        if (omitted && matches.size > limit && best.length === limit) {
          const kept = new Set(best.map((m) => m.entityId))
          for (const [item, hit] of matches) {
            if (kept.has(item.entityId) || (item.pauseAt !== undefined && now >= item.pauseAt)) continue
            // Don't scan extra paragraphs outside the window. Only a single
            // segment can prove that this answer duplicates the winner.
            omitted(hit.cosine, chunks.get(item.entityId)!.length === 1 ? item.passage : undefined)
          }
        }
      }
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
          if (!part.serviceFee && overlap > bestOverlap) {
            bestOverlap = overlap
            match.passage = part.passage
            match.location = location(part)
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
    const literal = mode === 'lexical' ? terms(topic, true) : undefined
    // A label must fit at least one of the forms below. When stripping
    // conversational text changed nothing, one substring scan suffices.
    const maxLabel = Math.max(full.length, text.length, literal?.length ?? 0)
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
    if (fee) {
      // A competing service quote may not share the customer's keywords.
      for (const label of fee.recall) {
        const list = postings.get(label.slice(0, 2))
        if (!list) continue
        for (const item of list) {
          if (item.epoch === scan) continue
          item.epoch = scan
          item.overlap = 0
          hits.push(item)
        }
      }
    }
    const first = text.slice(0, 2)
    for (const item of hits) {
      if (fee) {
        if (item.feePartial || item.location.partial) continue
        const price = fee.assess(item)
        const live = item.pauseAt === undefined || now < item.pauseAt
        if (!price) {
          if (live) fee.checkMixed(item)
          continue
        }
        if (live) fee.record(price)
      }
      const overlap = item.overlap
      if (exactLabel && !item.labels.includes(text)) continue
      let phrase = 0
      for (const k of item.labels)
        if (
          k.length >= 2 &&
          k.length > phrase &&
          k.length <= maxLabel &&
          (k === literal || full.includes(k) || (full !== text && text.includes(k)))
        )
          phrase = k.length
      const coverage = keys.size ? overlap / keys.size : 0
      // A shared suffix such as 保修 in 手机保修 and 耳机保修 is insufficient.
      // A full overlap already proves coverage. Avoid rescanning the body.
      if (!fee && phrase < 3 && text.length > 2) {
        if (overlap < 2 || coverage < 0.42) continue
        if (
          text.length >= 4 &&
          coverage < 1 &&
          !item.body.includes(first) &&
          !item.labels.some((k) => k.includes(first))
        )
          continue
      }
      let title = 0
      if (item.header.includes(text)) title = Math.min(keys.size, 3)
      else for (const key of keys) if (item.header.includes(key) && ++title === 3) break
      if (!fee && text.length === 2 && !phrase && !title) continue
      const score = Math.min(
        100,
        Math.round(
          (phrase ? 30 : 0) + Math.min(title * 8, 24) + 36 * coverage + (item.body.includes(text) ? 10 : 0),
        ),
      )
      // Retain exact labels before trimming the lane. A generic article
      // repeating the query in its body can otherwise crowd out the policy.
      if (
        literal &&
        (phrase >= literal.length || phrase >= full.length) &&
        (item.labels.includes(literal) || item.labels.includes(full))
      )
        admit(item, score, undefined, (labels ??= []))
      else admit(item, score)
    }
    if (labels?.length) return labels.concat(best.slice(0, limit - labels.length))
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
    nextPause: copies.nextPause,
    isCurrent,
  }
}
