import type { DatabaseSync } from 'node:sqlite'
import type { GraphCandidate } from '../knowledge.ts'
import type { manualEdgeTypes } from '../ontology.ts'
import { entityResolver, defaultMeaning, hasCodes } from './knowledgeEntities.ts'
import { knowledgeTopic } from './knowledgeQuery.ts'

const seedLimit = 8
const edgeBudget = 128

type Relation = (typeof manualEdgeTypes)[number]
type Arc = { to: string; type: Relation; reverse: boolean }
const priority: Record<Relation, number> = {
  synonym: 0,
  references: 1,
  appliesTo: 2,
  contains: 3,
  requires: 4,
  related: 5,
}

// Manual names use the same canonical form as ontology.ts. Full names take
// precedence over conversational framing. Keep negation, tiers, locations,
// punctuation in product codes, and other subject qualifiers intact.
function anchorId(names: Map<string, string | null>, query: string) {
  if (query.length > 500 || !names.size) return
  const subject = knowledgeTopic(query).replace(/\s+/gu, ' ').toLowerCase()
  if (names.has(subject)) return names.get(subject)
  const key = subject
    .replace(/^(?:(?:请问|您好|你好|我想问|我想了解|想了解|我想知道|问一下|关于)\s*)+/, '')
    .replace(/(?:是什么|是怎样的|有哪些|怎么查|怎么办|是多久|多久|怎么样)?(?:呢|吗|啊|呀)?$/, '')
    .trim()
  return names.get(key)
}

function build(
  nodes: { id: string; name: string; nameKey: string; identifier?: string | null }[],
  edges: { origin: string; target: string; type: Relation }[],
) {
  const manual = new Map<string, string>()
  const names = new Map<string, string | null>()
  for (const { id, name, nameKey } of nodes) {
    manual.set(id, name)
    // A product and policy may share a spelling. Do not guess which was meant.
    if (nameKey.length >= 2) names.set(nameKey, names.has(nameKey) ? null : id)
  }
  const links = new Map<string, Arc[]>()
  function link(from: string, to: string, type: Relation, reverse = false) {
    let list = links.get(from)
    if (!list) links.set(from, (list = []))
    list.push({ to, type, reverse })
  }
  for (const { origin, target, type } of edges) {
    link(origin, target, type)
    // A document referencing or applying to a manual entity is discoverable
    // from that entity. A citation between documents remains directional.
    if (
      type === 'related' ||
      type === 'synonym' ||
      (manual.has(target) && !manual.has(origin) && (type === 'references' || type === 'appliesTo'))
    )
      link(target, origin, type, true)
  }
  for (const list of links.values()) {
    list.sort(
      (a, b) =>
        priority[a.type] - priority[b.type] ||
        a.to.localeCompare(b.to) ||
        Number(a.reverse) - Number(b.reverse),
    )
    // Keep one extra edge as proof of truncation. No lookup can ever
    // traverse the remaining tail, even if it starts at this vertex.
    if (list.length > edgeBudget + 1) list.length = edgeBudget + 1
  }
  return { names, manual, links, identify: entityResolver(nodes) }
}

// Only ontology changes invalidate the bounded adjacency index. Changes made
// via another SQLite connection and cascaded edge removals advance the same
// transactional counter. No joins to catalogs, cases or articles on refresh.
export function knowledgeGraph(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_graph_clock (
    id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO knowledge_graph_clock VALUES(1,0);`)
  for (const table of ['ontology_nodes', 'ontology_edges'])
    for (const action of ['INSERT', 'UPDATE', 'DELETE'])
      db.exec(`CREATE TRIGGER IF NOT EXISTS graph_clock_${table}_${action}
        AFTER ${action} ON ${table}
        BEGIN UPDATE knowledge_graph_clock SET seq=seq+1 WHERE id=1; END;`)
  const clock = db.prepare('SELECT seq FROM knowledge_graph_clock WHERE id=1')
  const nodes = db.prepare('SELECT id,name,nameKey,identifier FROM ontology_nodes')
  const edges = db.prepare('SELECT origin,target,type FROM ontology_edges')
  const live = db.prepare('SELECT 1 FROM articles WHERE entityId=? AND live IS NOT NULL')
  const localDocument = (id: string) => !!live.get(id)
  const version = () => Number(clock.get()!.seq)
  let cache: { seq: number; index: ReturnType<typeof build> } | undefined
  function current() {
    if (cache && cache.seq === version()) return cache.index
    const transient = db.isTransaction
    db.exec('SAVEPOINT graph_read')
    try {
      const seq = version()
      const index = build(
        nodes.all() as Parameters<typeof build>[0],
        edges.all() as Parameters<typeof build>[1],
      )
      // Never cache uncommitted edits. A rollback can reuse their sequence.
      if (!transient) cache = { seq, index }
      return index
    } finally {
      db.exec('RELEASE graph_read')
    }
  }
  function search(query: string, seeds: readonly string[], isDocument = localDocument): GraphCandidate[] {
    const { names, manual, links } = current()
    if (!links.size) return []
    const found = new Map<string, GraphCandidate>()
    let remaining = edgeBudget
    let truncated = false
    // Only a known manual entity can bridge two edges. A document (even a
    // published one), auto-keyword, tag, or rule cannot contribute a third hop.
    function expand(start: string, via: string, first?: Arc) {
      const anchor = manual.get(start)
      let bridges: Map<string, Arc> | undefined
      for (const arc of links.get(via) ?? []) {
        const { to, type, reverse } = arc
        if (!remaining) {
          truncated = true
          return
        }
        remaining--
        if (to === start || found.has(to) || (first?.type === 'synonym' && type === 'synonym')) continue
        if (manual.has(to)) {
          if (!first && (!anchor || type === 'synonym')) {
            bridges ??= new Map()
            if (!bridges.has(to)) bridges.set(to, arc)
          }
          continue
        }
        if (!isDocument(to)) continue
        if (found.size === 16) {
          truncated = true
          return
        }
        found.set(to, {
          entityId: to,
          ...(anchor ? { anchor } : { seed: start }),
          relations: first ? [first.type, type] : [type],
          ...(first
            ? { via: manual.get(via), reverse: [first.reverse, reverse] }
            : reverse && { reverse: [true] }),
        })
      }
      if (!bridges) return
      for (const [id, edge] of bridges) {
        if (truncated) return
        expand(start, id, edge)
      }
    }
    const anchor = anchorId(names, query)
    if (anchor) expand(anchor, anchor)
    // Seeds come exclusively from the caller's authorized, ranked results.
    for (const id of new Set(seeds.slice(0, seedLimit))) {
      if (truncated) break
      if (!manual.has(id) && links.has(id) && isDocument(id)) expand(id, id)
    }
    // A bounded list is useful for inspection but cannot establish uniqueness.
    if (truncated || seeds.length > seedLimit) for (const item of found.values()) item.truncated = true
    return [...found.values()]
  }
  return {
    version,
    search,
    // Only an unambiguous, complete manual name can define an additional
    // question. A name never supplies evidence or authorizes a tool.
    subject: (text: string) => {
      const key = text.normalize('NFKC').toLowerCase()
      const { names, manual } = current()
      let best: string | undefined
      for (const [name, id] of names) {
        if (!id || !key.includes(name)) continue
        if (best && !name.includes(best) && !best.includes(name)) return
        if (!best || best.length < name.length) best = name
      }
      if (best) return manual.get(names.get(best)!)
    },
    identify: (raw: string) => (hasCodes(raw) ? current().identify(raw) : defaultMeaning(raw)),
  }
}
