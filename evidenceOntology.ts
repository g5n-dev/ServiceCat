import type { EvidenceReport, Sample } from './evidence.ts'
import { visitEvidenceTags } from './evidenceTags.ts'
import type { OntologyNode } from './ontology.ts'

// The client already has the sample. Only field names and zero-based tag
// positions travel with its provenance, never a second copy of the content.
export type OriginEntry = {
  seq: number
  source: string
  at: number
  created?: boolean
  fields: string[]
  tags?: number[]
}

export type TagReviewEvent = {
  scope: 'default' | 'sample'
  action: 'confirm' | 'ignore' | 'reset' | 'accept'
  by: string
  at: number
  nodeId?: string
}

export type TagTrace = {
  reason: 'new-sample' | 'new-label' | 'changed' | 'entity' | 'unknown' | 'current' | 'unreviewed'
  origins: (OriginEntry & { changed: boolean })[]
  history: TagReviewEvent[]
}

export type TagOverride = {
  sampleId: string
  status: 'confirmed' | 'ignored' | 'stale'
  nodeId?: string
  documentChanged?: true
  by: string
  at: number
}

export type TagGroup = {
  run: string
  label: string
  sampleIds: string[]
  candidates: string[]
  status: 'unmatched' | 'ambiguous' | 'suggested' | 'confirmed' | 'ignored' | 'stale'
  nodeId?: string
  documentChanged?: true
  revision: string | null
  by?: string
  at?: number
  overrides?: TagOverride[]
  // Membership outside the default's reviewed scope. An exception can
  // temporarily mask one of these IDs, but resetting it must not grant approval.
  pendingSampleIds?: string[]
}

// Reports are immutable snapshots. Keep one index per override list, even
// when a reviewer checks every sample affected by the same imported label.
const indices = new WeakMap<TagOverride[], Map<string, TagOverride>>()
const pending = new WeakMap<string[], Set<string>>()
function exception(group: TagGroup, sampleId: string) {
  if (!group.overrides?.length) return
  let index = indices.get(group.overrides)
  if (!index) {
    index = new Map(group.overrides.map((item) => [item.sampleId, item]))
    indices.set(group.overrides, index)
  }
  return index.get(sampleId)
}

function outside(group: TagGroup, sampleId: string) {
  const ids = group.pendingSampleIds
  if (!ids?.length) return false
  let set = pending.get(ids)
  if (!set) {
    set = new Set(ids)
    pending.set(ids, set)
  }
  return set.has(sampleId)
}

export function needsTagReview(group: TagGroup, sampleId: string) {
  return outside(group, sampleId) && !exception(group, sampleId)
}

export function effectiveTag(group: TagGroup, sampleId: string): TagGroup | TagOverride {
  // A stale exception still masks the default until the reviewer resolves it.
  const override = exception(group, sampleId)
  if (override) return override
  return outside(group, sampleId) ? { ...group, status: 'stale' } : group
}

// An entity filter is a condition on this sample, not on the label being
// edited. Any still-valid alias on the same sample satisfies it.
export function linksEntity(group: TagGroup, sampleId: string, entityId: string) {
  const tag = effectiveTag(group, sampleId)
  return tag.status === 'confirmed' && tag.nodeId === entityId
}
export function hasConfirmedEntity(groups: TagGroup[], sampleId: string, entityId: string) {
  return groups.some((group) => linksEntity(group, sampleId, entityId))
}

export type TagReport = {
  groups: TagGroup[]
  nodes: OntologyNode[]
  truncated: boolean
  runRevision: string
  otherRevision?: string
}

// A changed default is still a rule to review even when all its samples
// have overrides. Count each label once, never as a confirmed sample.
export function changedDocument(group: TagGroup, id: string) {
  return !!(
    (group.documentChanged && group.nodeId === id) ||
    group.overrides?.some((o) => o.documentChanged && o.nodeId === id)
  )
}

export type LinkedRuns = {
  changes?: { run: string; revision: string; labels: string[] }[]
  runs: { run: string; count: number; labels: string[]; revision: string }[]
}

export type TagState = 'unreviewed' | 'stale' | 'confirmed' | 'ignored'
export type TagCounts = Record<TagState, number>

export function reviewState(status: TagGroup['status']): TagState {
  return status === 'confirmed' || status === 'ignored' || status === 'stale' ? status : 'unreviewed'
}

export type ConfirmedTags = Pick<TagReport, 'runRevision' | 'otherRevision'> & {
  nodes: (Pick<OntologyNode, 'id' | 'name' | 'type' | 'source'> & { sampleIds: string[] })[]
  queue?: Record<string, TagCounts>
}

// Only the workspace import sets top-level local. External identifiers can
// be identical to real turn IDs and must never create navigation on their own.
export function sourceTurn(sample: Sample) {
  return sample.local &&
    sample.local === sample.data.turnId &&
    sample.data.sessionId &&
    sample.sources.includes('studio')
    ? sample.local
    : undefined
}

// The report already contains the sample → label relationships. The review
// view has only the catalog and persisted decisions, including reset locks.
export type ReviewedTags = Omit<TagReport, 'groups'> & { groups: Omit<TagGroup, 'sampleIds'>[] }

export const tagKey = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

export function entityNames(nodes: Iterable<OntologyNode>) {
  const byName = new Map<string, string[]>()
  for (const { name, id } of nodes) {
    const label = tagKey(name)
    const list = byName.get(label) ?? []
    if (list.length < 12) list.push(id)
    byName.set(label, list)
  }
  return byName
}
type Group = Pick<TagGroup, 'run' | 'label' | 'sampleIds'>
export function collectTags(
  run: string,
  samples: Sample[],
  only?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  onExcluded?: (sampleId: string) => void,
) {
  const groups = new Map<string, Group>()
  for (const sample of samples) {
    visitEvidenceTags(sample.data.ontologyTags, (k, label) => {
      if (only && !only.has(k)) {
        onExcluded?.(sample.id)
        return
      }
      let group = groups.get(k)
      if (!group) {
        group = { run, label, sampleIds: [] }
        groups.set(k, group)
      }
      if (group.sampleIds.at(-1) !== sample.id) group.sampleIds.push(sample.id)
    })
  }
  return groups
}

export function suggested(group: Group, byName: Map<string, string[]>, truncated: boolean): TagGroup {
  const candidates = byName.get(tagKey(group.label)) ?? []
  const status = !candidates.length
    ? 'unmatched'
    : candidates.length > 1 || truncated
      ? 'ambiguous'
      : 'suggested'
  return { ...group, candidates, status, revision: null }
}

export function hydrateTagReport(data: ReviewedTags, report: EvidenceReport): TagReport {
  if (data.runRevision !== report.run.revision || data.otherRevision !== report.other?.revision)
    return { ...data, groups: [] }
  const byName = entityNames(data.nodes)
  function hydrate(run: string, samples: Sample[]) {
    const reviewed = new Map(data.groups.filter((g) => g.run === run).map((g) => [tagKey(g.label), g]))
    return Array.from(collectTags(run, samples), ([k, group]) => {
      const saved = reviewed.get(k)
      return saved ? { ...saved, sampleIds: group.sampleIds } : suggested(group, byName, data.truncated)
    })
  }
  return {
    ...data,
    groups: [
      ...hydrate(report.run.run, report.a),
      ...(report.other ? hydrate(report.other.run, report.b) : []),
    ],
  }
}
