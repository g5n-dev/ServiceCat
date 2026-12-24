import type { CaseTag, Ontology, OntologyNode } from './ontology.ts'
import type { Turn } from './turns.ts'
import { matchesTerm } from './intentTerms.ts'
import { modelResult } from './modelEvents.ts'

export type CaseKind = 'ontology' | 'intent' | 'capability' | 'prompt' | 'policy' | 'model'
export type Citation = { source: 'platform' | 'tenant'; ref: string; liveRevision: string }
export type CaseScope = { kind: CaseKind; key: string; agentId?: string; focus?: string; citation?: Citation }
const revision = /^[a-f0-9]{32}$/
export function liveCitation(node?: OntologyNode): Citation | undefined {
  if (!node || node.type !== 'document' || node.status === 'draft' || !revision.test(node.id)) return
  const { source, ref, liveRevision } = node
  if (
    (source === 'platform' || source === 'tenant') &&
    ref &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(ref) &&
    typeof liveRevision === 'string' &&
    revision.test(liveRevision)
  )
    return { source, ref, liveRevision }
}

export type CitationVersion = 'current' | 'historical' | 'unknown'
export const citationVersion = (recorded: string, live: string): CitationVersion =>
  !recorded ? 'unknown' : recorded === live ? 'current' : 'historical'

// Never reinterpret a stale link as a request for the latest publication or as a tag filter.
export function citedTurns(index: ReturnType<typeof indexCases>, { kind, key, citation }: CaseScope) {
  const live = liveCitation(index.nodes.get(key))
  if (
    kind !== 'ontology' ||
    !live ||
    !citation ||
    live.ref !== citation.ref ||
    live.source !== citation.source ||
    live.liveRevision !== citation.liveRevision
  )
    return
  return index.citations.get(key) ?? new Map<Turn, Map<string, Set<string>>>()
}
export const caseKey = (sessionId: string, messageId: string) => JSON.stringify([sessionId, messageId])
export const turnKey = (turn: Turn) => caseKey(turn.session.id, turn.input.id)

// Build only when the case browser is open. A many-to-many association counts
// a turn once even when several sibling intents invoked the same capability.
export function indexCases(turns: Turn[], graph?: Ontology) {
  const buckets: Record<CaseKind, Map<string, Turn[]>> = {
    intent: new Map(),
    capability: new Map(),
    prompt: new Map(),
    policy: new Map(),
    model: new Map(),
    ontology: new Map(),
  }
  // A turn may cite several versions across sibling tasks. Missing legacy
  // revisions get their own bucket, never the document's current revision.
  const citations = new Map<string, Map<Turn, Map<string, Set<string>>>>()
  const confirmed = new Map<string, CaseTag[]>()
  const related = new Map<string, Set<string>>()
  const nodes = new Map(graph?.nodes.map((n) => [n.id, n]))
  const refs = new Map(
    graph?.nodes
      .filter((n) => n.ref && ['intent', 'capability'].includes(n.type))
      .map((n) => [n.type + '/' + n.ref, n.id]),
  )
  const neighbors = new Map<string, string[]>()
  const link = (a: string, b: string) => {
    const row = neighbors.get(a) ?? []
    row.push(b)
    neighbors.set(a, row)
  }
  for (const edge of graph?.edges ?? []) {
    if (edge.source === 'manual' || ['belongsTo', 'triggeredBy', 'hasKeyword'].includes(edge.type))
      link(edge.from, edge.to)
    if (edge.source === 'manual') link(edge.to, edge.from)
  }
  for (const tag of graph?.tags ?? []) {
    if (!nodes.has(tag.nodeId)) continue
    const key = caseKey(tag.sessionId, tag.messageId)
    const list = confirmed.get(key) ?? []
    list.push(tag)
    confirmed.set(key, list)
  }
  const byId = new Map<string, Turn>()
  for (const turn of turns) {
    const key = turnKey(turn)
    byId.set(key, turn)
    const direct = new Set<string>()
    function add(kind: CaseKind, id: unknown) {
      if (typeof id !== 'string' || !id) return
      const rows = buckets[kind].get(id) ?? []
      if (rows.at(-1) !== turn) rows.push(turn)
      buckets[kind].set(id, rows)
      const entity = refs.get(kind + '/' + id)
      if (entity) direct.add(entity)
    }
    for (const intent of turn.intents) add('intent', intent.ruleId)
    for (const task of turn.jobs) {
      add('capability', task.capabilityId)
      // The public document ID can be recycled. Only trust the permanent
      // incarnation recorded on an actual completed knowledge lookup.
      if (
        task.status !== 'completed' ||
        task.capabilityId !== 'knowledge.query' ||
        task.sessionId !== turn.session.id
      )
        continue
      const result = task.result as
        | {
            documentId?: string
            documentEntityId?: string
            documentRevision?: unknown
            message?: unknown
            source?: { scope?: string }
          }
        | undefined
      const doc = result?.documentEntityId && nodes.get(result.documentEntityId)
      if (
        doc &&
        doc.type === 'document' &&
        doc.ref === result.documentId &&
        doc.source === result.source?.scope
      ) {
        direct.add(doc.id)
        if (
          !liveCitation(doc) ||
          task.sandbox ||
          turn.session.demo ||
          turn.session.sandbox ||
          turn.session.simulation ||
          turn.input.streaming
        )
          continue
        const recorded = result.documentRevision
        if (recorded !== undefined && (typeof recorded !== 'string' || !revision.test(recorded))) continue
        const rows = citations.get(doc.id) ?? new Map<Turn, Map<string, Set<string>>>()
        const versions = rows.get(turn) ?? new Map<string, Set<string>>()
        const snippets = versions.get(recorded ?? '') ?? new Set<string>()
        if (typeof result.message === 'string' && result.message.trim()) snippets.add(result.message)
        versions.set(recorded ?? '', snippets)
        rows.set(turn, versions)
        citations.set(doc.id, rows)
      }
    }
    if (turn.input.caseInfo) {
      add('prompt', turn.input.caseInfo.promptVersion)
      add('policy', turn.input.caseInfo.policyVersion)
      add('model', turn.input.caseInfo.model?.id)
    }
    for (const e of turn.events) {
      if (e.type === 'message.received') {
        add('prompt', e.data.promptVersion)
        add('policy', e.data.policyVersion)
      }
      if (modelResult(e)) add('model', e.data.modelId)
    }
    if (!graph) continue
    for (const tag of confirmed.get(key) ?? []) direct.add(tag.nodeId)
    // Only one hop. A rule's unused aliases and every descendant of a
    // category must not be treated as if the customer mentioned them.
    const inferred = new Set(direct)
    const text = turn.input.text.toLowerCase()
    for (const entity of direct) {
      const origin = nodes.get(entity)
      if (origin?.type === 'document') {
        // The tenant graph projects the latest draft. An old lookup cannot
        // attest to the new classification, even if the entity ID survived.
        const recorded = citations.get(entity)?.get(turn)
        const current = origin.liveRevision && recorded?.has(origin.liveRevision)
        // A manual tag can relate an otherwise unlinked turn to this document,
        // but must not upgrade a known historical lookup to the current edition.
        const manualOnly = !recorded && confirmed.get(key)?.some((t) => t.nodeId === entity)
        if (
          origin.status === 'modified' ||
          origin.status === 'draft' ||
          (origin.liveRevision && !current && !manualOnly)
        )
          continue
      }
      for (const id of neighbors.get(entity) ?? []) {
        const node = nodes.get(id)
        if (node && (node.type !== 'keyword' || matchesTerm(text, node.name.toLowerCase()))) inferred.add(id)
      }
    }
    for (const id of inferred) add('ontology', id)
    for (const tag of confirmed.get(key) ?? []) inferred.delete(tag.nodeId)
    if (inferred.size) related.set(key, inferred)
  }
  return { buckets, confirmed, related, nodes, byId, citations }
}
