import type { Sample } from './evidence.ts'
import type { ConfirmedTags, TagCounts } from './evidenceOntology.ts'
import { countEvidenceTags } from './evidenceTags.ts'
import { manualNodeTypes, type NodeType, type OntologySource } from './ontology.ts'

type Member = Pick<Sample, 'id' | 'data'>
type Snapshot = {
  run: { revision: string }
  other?: { revision: string }
  a: Member[]
  b: Member[]
}
type Entity = ConfirmedTags['nodes'][number]
type Counts = [stale: number, confirmed: number, ignored: number]
export type CompactQueue = Pick<ConfirmedTags, 'runRevision' | 'otherRevision'> & {
  layout: 'compact'
  size: number
  counts: Record<string, Counts>
  nodes: (Omit<Entity, 'sampleIds'> & { refs: string[] })[]
}

export const invalidIndex = '本体索引不完整，请重试。'
const types = new Set<NodeType>([
  ...manualNodeTypes,
  'category',
  'document',
  'keyword',
  'intent',
  'capability',
])
const sources = new Set<OntologySource>(['tenant', 'platform', 'rule', 'shared', 'manual'])

function check(condition: unknown): asserts condition {
  if (!condition) throw Error(invalidIndex)
}

// Prefixes are references within one revision pair only. Consider even
// untagged samples and BOTH sides. Neither order nor external IDs matter.
// All members of a collision bucket retain their complete internal UUIDs.
function references(samples: Member[]) {
  const seen = new Set<string>()
  const collided = new Set<string>()
  for (const { id } of samples) {
    const prefix = id.slice(0, 8)
    if (seen.has(prefix)) collided.add(prefix)
    else seen.add(prefix)
  }
  return (id: string) => {
    const prefix = id.slice(0, 8)
    return collided.has(prefix) ? id : prefix
  }
}

export function packQueue(data: ConfirmedTags, a: Member[], b: Member[] = []): CompactQueue {
  const { runRevision, otherRevision, queue, nodes } = data
  check(queue)
  const counts: Record<string, Counts> = Object.create(null)
  const rows = Object.entries(queue)
  const ref = references(rows.length ? a.concat(b) : [])
  let size = 0
  for (const [id, { stale, confirmed, ignored }] of rows) {
    if (stale || confirmed || ignored) {
      counts[ref(id)] = [stale, confirmed, ignored]
      size++
    }
  }
  return {
    runRevision,
    ...(otherRevision && { otherRevision }),
    layout: 'compact',
    size,
    counts,
    nodes: nodes.map(({ id, name, type, source, sampleIds }) => ({
      id,
      name,
      type,
      source,
      refs: sampleIds.map(ref),
    })),
  }
}

// Only cache immutable report membership, never decisions. A post-save
// refresh can reuse the normalized tag counts without keeping a closed
// report alive. Even identical UUIDs on a replacement report get a new map.
type Directory = Map<string, { id: string; n: number }>
const directories = new WeakMap<Snapshot, Directory>()
function newDirectory(report: Snapshot) {
  const samples = report.a.concat(report.b)
  const ref = references(samples)
  const entries: Directory = new Map()
  function append(start: number, end: number) {
    for (let i = start; i < end; i++) {
      const { id, data } = samples[i]
      const key = ref(id)
      check(!entries.has(key))
      entries.set(key, { id, n: countEvidenceTags(data.ontologyTags) })
    }
  }
  return { entries, append, size: samples.length }
}

function directory(report: Snapshot) {
  const cached = directories.get(report)
  if (cached) return cached
  const pending = newDirectory(report)
  pending.append(0, pending.size)
  directories.set(report, pending.entries)
  return pending.entries
}

// While the review request is in flight, count large reports in short tasks.
// A cancellation, duplicate ID or malformed last row must leave no partial
// directory for a later open. No review state is populated by this step.
export async function prepareQueue(report: Snapshot, signal: AbortSignal) {
  if (directories.has(report) || report.a.length + report.b.length < 512) return
  const pause = () => new Promise<void>((resume) => setTimeout(resume, 0))
  await pause()
  if (signal.aborted || directories.has(report)) return
  const pending = newDirectory(report)
  let start = performance.now()
  for (let i = 0; i < pending.size; i += 128) {
    const end = Math.min(i + 128, pending.size)
    pending.append(i, end)
    if (end < pending.size && performance.now() - start >= 2) {
      await pause()
      if (signal.aborted || directories.has(report)) return
      start = performance.now()
    }
  }
  directories.set(report, pending.entries)
}

// The browser already has the immutable report. Unreviewed labels are the
// remainder after applying effective decisions, not the number of missing
// entity links: several labels on one sample can denote the same entity.
export function unpackQueue(data: CompactQueue, report: Snapshot): ConfirmedTags {
  const { runRevision, otherRevision, counts, nodes } = data
  check(
    data.layout === 'compact' &&
      runRevision === report.run.revision &&
      otherRevision === report.other?.revision,
  )
  check(counts && typeof counts === 'object' && !Array.isArray(counts) && Array.isArray(nodes))
  check(data.size === Object.keys(counts).length)
  const byRef = directory(report)
  const queue: Record<string, TagCounts> = {}
  let remaining = data.size
  let linkedSamples = 0
  for (const [key, { id, n }] of byRef) {
    if (!n) continue
    if (!Object.hasOwn(counts, key)) {
      queue[id] = { unreviewed: n, stale: 0, confirmed: 0, ignored: 0 }
      continue
    }
    const row = counts[key]
    check(Array.isArray(row) && row.length === 3 && row.every((v) => Number.isInteger(v) && v >= 0))
    const [stale, confirmed, ignored] = row
    const unreviewed = n - stale - confirmed - ignored
    check(unreviewed >= 0 && unreviewed < n)
    queue[id] = { unreviewed, stale, confirmed, ignored }
    if (confirmed) linkedSamples++
    remaining--
  }
  check(remaining === 0)
  const ids = new Set<string>()
  const links = new Map<string, number>()
  const expanded = nodes.map((node) => {
    check(node && typeof node === 'object')
    const { id, name, type, source, refs } = node
    check(typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && !ids.has(id))
    ids.add(id)
    check(typeof name === 'string' && name.length && types.has(type) && sources.has(source))
    check(
      Array.isArray(refs) && refs.length && refs.length <= data.size && new Set(refs).size === refs.length,
    )
    const sampleIds = refs.map((key) => {
      const sampleId = byRef.get(key)?.id
      check(sampleId)
      const count = (links.get(sampleId) ?? 0) + 1
      check(count <= queue[sampleId]?.confirmed)
      links.set(sampleId, count)
      return sampleId
    })
    return { id, name, type, source, sampleIds }
  })
  // Each link above belongs to a confirmed sample. Every such sample must
  // appear at least once, including those with more labels than entities.
  check(links.size === linkedSamples)
  return { runRevision, ...(otherRevision && { otherRevision }), nodes: expanded, queue }
}
