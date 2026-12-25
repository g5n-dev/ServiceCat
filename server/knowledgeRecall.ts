// Retrieval only deals with published snapshots. It has no access to a
// router, tenant credentials, task state or untrusted network content.
import type { GraphCandidate, Match, RecallRank, RecallTrace } from '../knowledge.ts'
import { rank, type makeIndex } from './knowledgeIndex.ts'
import { knowledgeAlias, knowledgeTopic, normalize, terms, type PauseCheck } from './knowledgeQuery.ts'

type Index = ReturnType<typeof makeIndex>
type Graph = {
  search(query: string, seeds: readonly string[], exists: (id: string) => boolean): GraphCandidate[]
}
type Row = { match: Match; info: RecallRank }
const compare = (a: Match, b: Match) => rank(b) - rank(a) || b.score - a.score || a.id.localeCompare(b.id)
const reciprocal = (position?: number) => (position ? 21 / (20 + position) : 0)
const round = (x: number) => Math.round(x * 1000) / 1000
const blocked = (check: PauseCheck) => ('found' in check ? check.found : check.size > 0)

// Rank fusion combines lane positions rather than treating a cosine as a
// lexical score. The second pass scores each query and passage jointly. Exact
// labels are authoritative. Neighbours never displace independent evidence.
function rerank(row: Row, subject: string) {
  const { match, info } = row
  const direct = !!(info.lexical || info.vector)
  info.fusion = round(reciprocal(info.lexical) + reciprocal(info.vector))
  let alignment = 0
  if (subject.length >= 2) {
    if (normalize(match.title).includes(subject)) alignment += 6
    if (normalize(match.passage).includes(subject)) alignment += 3
  }
  const link = info.graph ? (info.graph.seed ? 1 : 4) / info.graph.relations.length : 0
  info.final = round(
    (direct ? rank(match) : (rank(match) - 48) / 4) +
      7 * info.fusion +
      alignment +
      link +
      (info.exact ? 120 : 0),
  )
  match.retrieval = info
}

export function recallKnowledge(
  text: string,
  now: number,
  paused: PauseCheck,
  tenant: Index,
  platform: Index,
  graph?: Graph,
  explain = false,
) {
  const start = explain ? performance.now() : 0
  const topic = knowledgeTopic(text)
  const full = normalize(topic)
  // Product codes can be optional for broad word matching, never for an
  // exact-label bonus or for deciding between a general and a specific rule.
  const subject = terms(topic, true)
  const alias = /营业时间|包邮/.test(text) ? knowledgeAlias(subject) : undefined
  const indexes = [tenant, platform]
  // Two scores and one reference suffice to test any eventual winner against
  // the best omitted candidate with different wording, across both libraries.
  let highest = -1,
    other = -1,
    passage: string | undefined
  function omitted(cosine: number, body?: string) {
    if (cosine > highest) {
      if (body !== passage) other = highest
      highest = cosine
      passage = body
    } else if (body !== passage && cosine > other) other = cosine
  }
  const collect = (q: string, mode: 'lexical' | 'alias' | 'semantic') =>
    indexes
      .flatMap((index) => index.search(q, now, paused, mode, 8, mode === 'semantic' ? omitted : undefined))
      .sort(compare)
  let lexical = collect(text, 'lexical')
  let matchedAlias: string | undefined
  if (alias && !lexical.length && !blocked(paused)) {
    lexical = collect(alias, 'alias')
    if (lexical.length || blocked(paused)) matchedAlias = alias
  }
  // A pause in either scope must not silently route to another wording,
  // graph neighbour or external provider. Preserve exact alias semantics.
  const restricted = blocked(paused) ? 'paused' : alias ? 'alias' : undefined
  const lexicalEnd = explain ? performance.now() : 0
  const vector =
    !restricted && (tenant.hasVectors() || platform.hasVectors()) ? collect(text, 'semantic') : []
  const vectorEnd = explain ? performance.now() : 0
  const pool = new Map<string, Row>()
  function include(match: Match) {
    const id = match.entityId!
    let row = pool.get(id)
    if (!row) {
      row = { match, info: { fusion: 0, final: 0 } }
      pool.set(id, row)
    }
    return row.info
  }
  let exact = false
  for (const [i, match] of lexical.entries()) {
    const info = include(match)
    info.lexical = i + 1
    const index = match.scope === 'tenant' ? tenant : platform
    if (index.exact(match.entityId!, full) || index.exact(match.entityId!, subject) || matchedAlias) {
      info.exact = true
      exact = true
    }
  }
  for (const [i, match] of vector.entries()) {
    const info = include(match)
    info.vector = i + 1
    info.cosine = match.semantic?.cosine
  }
  let expanded = 0
  if (graph && !restricted && !blocked(paused)) {
    // The graph owns its traversal limit. It must see overflow in the
    // merged lanes so it can mark incomplete paths before display trimming.
    const seeds = [...pool.keys()]
    const paths = graph.search(text, seeds, (id) => tenant.has(id) || platform.has(id))
    if (paths.length) {
      const byId = new Map(paths.map((path) => [path.entityId, path]))
      const ids = [...byId.keys()]
      for (const index of indexes) {
        for (const hit of index.search(text, now, paused, { ids }, 16)) {
          const path = byId.get(hit.entityId!)!
          include(hit).graph = path
          expanded++
        }
      }
    }
  }
  const graphEnd = explain ? performance.now() : 0
  const rows: Row[] = []
  for (const row of pool.values()) {
    // A direct label shields the answer from semantically similar but
    // unrelated documents. The trace still counts the independent lane.
    if (exact && !row.info.lexical && !row.info.graph) continue
    rerank(row, subject)
    rows.push(row)
  }
  const direct = (r: Row) => Number(Boolean(r.info.lexical || r.info.vector))
  rows.sort((a, b) => direct(b) - direct(a) || b.info.final - a.info.final || compare(a.match, b.match))
  // Check all observed alternatives before the per-library display cap.
  // A sixth competing document must not become a unique answer by truncation.
  const first = rows[0]
  const cosine = first?.match.semantic?.cosine
  if (
    cosine !== undefined &&
    (cosine - (passage === first.match.passage ? other : highest) < 0.03 ||
      rows.some(
        (r) =>
          r.match.passage !== first.match.passage &&
          r.info.cosine !== undefined &&
          cosine - r.info.cosine < 0.03,
      ))
  )
    first.info.vectorConflict = true
  if (
    first?.info.graph?.anchor &&
    !first.info.vector &&
    !first.info.lexical &&
    (blocked(paused) ||
      rows.some((row) => row.info.graph?.anchor && row.match.passage !== first.match.passage))
  )
    first.info.graph.ambiguous = true
  const counts = { tenant: 0, platform: 0 }
  const hits: Match[] = []
  for (const row of rows) {
    if (++counts[row.match.scope] > 5 || hits.length === 8) {
      // A competing exact rule may fall just beyond the staff display cap.
      // It cannot be silently treated as agreement with the winner.
      if (first?.info.exact && row.info.exact) first.info.exactOverflow = true
      continue
    }
    hits.push(row.match)
  }
  const recall: RecallTrace | undefined = explain
    ? {
        stages: {
          lexicalMs: round(lexicalEnd - start),
          vectorMs: round(vectorEnd - lexicalEnd),
          graphMs: round(graphEnd - vectorEnd),
          rerankMs: round(performance.now() - graphEnd),
        },
        lexical: lexical.length,
        vector: vector.length,
        graph: expanded,
        merged: pool.size,
        elapsedMs: round(performance.now() - start),
        restricted,
      }
    : undefined
  return { hits, matchedAlias, recall }
}
