import type { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import type { EvidenceRun } from '../evidence.ts'
import type { DocumentScope } from '../replyChecks.ts'
import { packQueue } from '../evidenceCompact.ts'
import {
  changedDocument,
  effectiveTag,
  hasConfirmedEntity,
  collectTags,
  entityNames,
  reviewState,
  suggested,
  tagKey,
  type ReviewedTags,
  type LinkedRuns,
  type TagGroup,
  type TagReport,
  type TagOverride,
  type ConfirmedTags,
  type TagCounts,
} from '../evidenceOntology.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'
import { evidenceDecisions, reviewConflict, type Decision, type Exception } from './evidenceDecisions.ts'
import { matchesScope, uncovered } from './evidenceScope.ts'
import { reviewRevision } from './knowledgeRevision.ts'
import { splitEvidenceTags } from '../evidenceTags.ts'
import type { evidenceOrigins } from './evidenceOrigins.ts'
import { explainReview } from './evidenceTrace.ts'

export type Directory = () => Pick<Ontology, 'nodes' | 'truncated'>
const name = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\x00-\x1f\x7f]+$/)
const entity = z.string().regex(/^[a-f0-9]{32}$/)
const select = z
  .strictObject({
    run: name,
    other: name.optional(),
    view: z.enum(['confirmed', 'reviewed']).optional(),
    queue: z.literal('1').optional(),
    layout: z.literal('compact').optional(),
  })
  .refine((v) => !v.queue || v.view === 'confirmed')
  .refine((v) => !v.layout || v.queue === '1')
const label = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+$/u)
export const documentScopeSchema = z.strictObject({
  nodeId: entity,
  nodeRevision: z.string().regex(/^[a-f0-9]{64}$/),
  label: label.refine((value) => {
    try {
      const [single] = splitEvidenceTags(value)
      return !!single && tagKey(single) === tagKey(value)
    } catch {
      return false
    }
  }),
  revision: z.uuid(),
})
const inspect = z.strictObject({
  run: name,
  runRevision: z.uuid(),
  sampleId: z.uuid(),
  label,
  revision: z.union([z.uuid(), z.literal('none')]),
})
const sampleQuery = inspect.pick({ run: true, runRevision: true, sampleId: true })
const writeQuery = z.strictObject({ view: z.enum(['sample', 'group']).optional() })
const edit = z
  .object({
    run: name,
    runRevision: z.uuid(),
    sampleId: z.uuid().optional(),
    label,
    revision: z.uuid().nullable(),
    action: z.enum(['confirm', 'ignore', 'reset', 'accept']),
    queueEntityId: entity.optional(),
    nodeId: entity.optional(),
    nodeRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .refine((v) => (v.action === 'confirm' ? !!v.nodeId && !!v.nodeRevision : !v.nodeId && !v.nodeRevision))
  .refine((v) => v.action !== 'accept' || !!v.sampleId)
const filteredGroupEdit = edit.refine((v) => !!v.sampleId && !!v.queueEntityId)
// Name matches are only hints. The permanent identity and a fingerprint of
// the entity as reviewed are required to keep a confirmed mapping active.
function catalog(read: Directory) {
  const { nodes, truncated } = read()
  const byId = new Map<string, OntologyNode>()
  for (const node of nodes) {
    const revision = reviewRevision(node)
    const { id, name, type, source } = node
    byId.set(id, { id, name, type, source, revision, ...(node.ref && { ref: node.ref }) })
  }
  return { byId, byName: entityNames(byId.values()), truncated }
}
type Catalog = ReturnType<typeof catalog>
// Scope membership hashes include the run ID and the individual sample, not
// its position. Limit hashing and display spelling to this sample. Accepting
// a default still needs the entire original run for scope and trace cursors.
function sampleProjection(run: EvidenceRun, id: string) {
  const sample = run.samples.find((s) => s.id === id)
  if (!sample) throw Error('样本不属于当前批次')
  const source = { ...run, samples: [sample] }
  return { source, groups: collectTags(source.run, source.samples) }
}
function resolve(
  source: EvidenceRun,
  c: Catalog,
  decision: Decision | Exception,
): Omit<TagOverride, 'sampleId'> {
  const target = decision.node ? c.byId.get(decision.node) : undefined
  const changed = !!decision.node && target?.revision !== decision.fingerprint
  const stale =
    decision.batch !== source.id ||
    (decision.version !== source.revision &&
      (!decision.scope ||
        ('sample' in decision && !matchesScope(source, decision.sample, decision.scope)))) ||
    changed
  return {
    by: decision.author,
    at: decision.at,
    ...(decision.node && { nodeId: decision.node }),
    ...(changed && target?.type === 'document' && { documentChanged: true as const }),
    status: stale ? 'stale' : decision.action === 'ignore' ? 'ignored' : 'confirmed',
  }
}

function describe(
  group: Pick<TagGroup, 'run' | 'label' | 'sampleIds'>,
  source: EvidenceRun,
  c: Catalog,
  decision?: Decision,
  exceptions?: Exception[],
): TagGroup {
  const base = decision && decision.action !== 'reset' ? resolve(source, c, decision) : undefined
  const pendingSampleIds =
    base && base.status !== 'stale' && decision?.scope && decision.version !== source.revision
      ? uncovered(source, group.sampleIds, decision.scope)
      : undefined
  const overrides = exceptions?.map((row) => ({ sampleId: row.sample, ...resolve(source, c, row) }))
  return {
    ...suggested(group, c.byName, c.truncated),
    revision: decision?.revision ?? null,
    ...base,
    ...(pendingSampleIds?.length && { pendingSampleIds }),
    ...(overrides?.length && { overrides }),
  }
}

export function evidenceOntology(
  db: DatabaseSync,
  load: (key: string) => EvidenceRun,
  directory: Directory,
  origins: ReturnType<typeof evidenceOrigins>,
) {
  const records = evidenceDecisions(db)
  // Called inside the review write transaction. An expired default does
  // not include members whose own decision has already replaced it.
  function checkDocument(run: EvidenceRun, scope: DocumentScope, samples: string[]): DocumentScope {
    const c = catalog(directory)
    const target = c.byId.get(scope.nodeId)
    if (target?.type !== 'document' || target.revision !== scope.nodeRevision)
      throw Object.assign(Error('文档已更新或撤回，请重新读取标签后核对。'), { status: 409 })
    const key = tagKey(scope.label)
    const { decision, exceptions } = records.forGroup(run.run, key)
    if (decision?.revision !== scope.revision || decision.batch !== run.id) throw reviewConflict()
    const members = collectTags(run.run, run.samples, new Set([key])).get(key)
    if (!members) throw reviewConflict()
    const ids = new Set(members.sampleIds)
    const group = describe(members, run, c, decision, exceptions)
    for (const id of samples) {
      const tag = effectiveTag(group, id)
      if (!ids.has(id) || !tag.documentChanged || tag.nodeId !== scope.nodeId) throw reviewConflict()
    }
    return { ...scope, label: group.label }
  }
  function sampleGroups({ source, groups }: ReturnType<typeof sampleProjection>, c: Catalog) {
    const { defaults, exceptions } = records.forSample(source.run, source.samples[0].id, [...groups.keys()])
    return Array.from(groups, ([key, group]) =>
      describe(group, source, c, defaults.get(key), exceptions.get(key)),
    )
  }
  function grouped(
    source: EvidenceRun,
    c: Catalog,
    reviewedOnly = false,
    onUnreviewed?: (sampleId: string) => void,
  ) {
    const { defaults, exceptions } = records.history(source.run)
    if (reviewedOnly && !defaults.size && !onUnreviewed) return []
    return Array.from(
      collectTags(source.run, source.samples, reviewedOnly ? defaults : undefined, onUnreviewed),
      ([k, group]) => describe(group, source, c, defaults.get(k), exceptions.get(k)),
    )
  }
  // Use one resolution path for the rule filter and the graph. An ignored
  // or expired exception overrides the group even when it has no node ID.
  function confirmed(
    runs: EvidenceRun[],
    c: Catalog,
    {
      only,
      queue,
      compact,
      changes,
    }: { only?: string; queue?: Record<string, TagCounts>; compact?: boolean; changes?: Set<string> } = {},
  ) {
    const index = new Map<string, { samples: Set<string>; labels: Set<string> }>()
    function count(id: string, state: keyof TagCounts) {
      // Reset locks still have groups, but no decision for unassigned samples.
      if (!queue || (compact && state === 'unreviewed')) return
      const row = (queue[id] ??= { unreviewed: 0, stale: 0, confirmed: 0, ignored: 0 })
      row[state]++
    }
    // A sample exception always has a parent decision, even if reset. For
    // other labels we need only the count, never a catalog lookup or group.
    // The compact reader already has the original labels. Without a callback
    // grouped() can skip an entire run when it has no review records.
    const unreviewed = queue && !compact ? (id: string) => count(id, 'unreviewed') : undefined
    for (const run of runs) {
      for (const group of grouped(run, c, true, unreviewed)) {
        if (changes && only && changedDocument(group, only)) changes.add(group.label)
        for (const id of group.sampleIds) {
          const { status, nodeId } = effectiveTag(group, id)
          if (queue) count(id, reviewState(status))
          if (status !== 'confirmed' || !nodeId || (only && only !== nodeId)) continue
          const match = index.get(nodeId) ?? { samples: new Set<string>(), labels: new Set<string>() }
          match.samples.add(id)
          match.labels.add(group.label)
          index.set(nodeId, match)
        }
      }
    }
    return index
  }
  // Count only newly affected decisions. Already pending samples and
  // previously unreviewed labels must not inflate the preview. Never send
  // this information in the write-only SDK response.
  function preview(previous: EvidenceRun | undefined, next: EvidenceRun, touched: Set<string>) {
    const samples = new Set<string>()
    const revisions: unknown[] = []
    let labels = 0,
      overrides = 0
    if (previous && touched.size) {
      const { defaults, exceptions } = records.history(previous.run)
      if (defaults.size) {
        const affected = next.samples.filter((s) => touched.has(s.id))
        const groups = collectTags(next.run, affected, defaults)
        if (groups.size) {
          const c = catalog(directory)
          const originals = collectTags(previous.run, previous.samples, groups)
          for (const [key, group] of groups) {
            const original = originals.get(key)
            if (!original) continue
            const before = describe(original, previous, c, defaults.get(key), exceptions.get(key))
            revisions.push([
              key,
              before.revision,
              before.status,
              before.overrides?.map((o) => [o.sampleId, o.status]),
            ])
            let count = false
            for (const id of group.sampleIds) {
              // For new members the existing default tells us a review will
              // be needed. It never constitutes approval for their new data.
              const current = effectiveTag(before, id)
              if (current.status !== 'confirmed' && current.status !== 'ignored') continue
              if ('sampleId' in current) overrides++
              count = true
              samples.add(id)
            }
            if (count) labels++
          }
        }
      }
    }
    return {
      revisions,
      reviewImpact: samples.size ? { samples: samples.size, labels, overrides } : undefined,
    }
  }
  function readSnapshot<T>(read: () => T) {
    // Both sides, the entity catalog and the decisions must use one SQLite
    // snapshot, even when another connection reviews a label during the read.
    db.exec('BEGIN')
    try {
      const result = read()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function snapshot<T>(input: z.infer<typeof sampleQuery>, select: (run: EvidenceRun) => T) {
    return readSnapshot(() => {
      const run = load(input.run)
      if (run.revision !== input.runRevision) throw reviewConflict()
      return select(run)
    })
  }
  const router = Router()
  router.get('/sample', (req, res) => {
    const input = sampleQuery.parse(req.query)
    const result = snapshot<TagReport>(input, (run) => {
      const c = catalog(directory)
      return {
        runRevision: run.revision,
        nodes: [...c.byId.values()],
        truncated: c.truncated,
        groups: sampleGroups(sampleProjection(run, input.sampleId), c),
      }
    })
    res.json(result)
  })
  router.get('/trace', (req, res) => {
    const input = inspect.parse(req.query)
    const k = tagKey(input.label)
    const result = snapshot(input, (run) => {
      const sample = run.samples.find((s) => s.id === input.sampleId)
      const position = splitEvidenceTags(sample?.data.ontologyTags).findIndex((t) => tagKey(t) === k)
      if (!sample || position < 0) throw Error('该样本未包含此标签，请刷新后重试')
      const { decision, history } = records.trace(
        run,
        k,
        sample.id,
        input.revision === 'none' ? null : input.revision,
      )
      const entityChanged =
        !!decision?.node && catalog(directory).byId.get(decision.node)?.revision !== decision.fingerprint
      return explainReview(
        run,
        sample.id,
        position,
        decision,
        entityChanged,
        origins.read(run.run, sample.id),
        history,
      )
    })
    res.json(result)
  })
  function report({ run, other, view, queue: includeQueue, layout }: z.infer<typeof select>) {
    if (run === other) throw Error('请选择两个不同批次')
    const a = load(run),
      b = other ? load(other) : undefined
    const c = catalog(directory)
    const runs = b ? [a, b] : [a]
    const revisions = { runRevision: a.revision, ...(b && { otherRevision: b.revision }) }
    if (view === 'confirmed') {
      const compact = layout === 'compact'
      const queue: Record<string, TagCounts> | undefined = includeQueue ? Object.create(null) : undefined
      const result: ConfirmedTags = {
        ...revisions,
        nodes: Array.from(confirmed(runs, c, { queue, compact }), ([id, match]) => {
          const { name, type, source } = c.byId.get(id)!
          return { id, name, type, source, sampleIds: [...match.samples] }
        }),
        ...(queue && { queue }),
      }
      return compact ? packQueue(result, a.samples, b?.samples) : result
    }
    if (view === 'reviewed') {
      const result: ReviewedTags = {
        ...revisions,
        nodes: [...c.byId.values()],
        truncated: c.truncated,
        groups: runs.flatMap((source) => grouped(source, c, true).map(({ sampleIds: _, ...rest }) => rest)),
      }
      return result
    }
    const result: TagReport = {
      ...revisions,
      nodes: [...c.byId.values()],
      truncated: c.truncated,
      groups: runs.flatMap((source) => grouped(source, c)),
    }
    return result
  }
  router.get('/', (req, res) => {
    const input = select.parse(req.query)
    res.json(readSnapshot(() => report(input)))
  })
  router.get('/links', (req, res) => {
    const { nodeId, include } = z
      .strictObject({ nodeId: entity, include: z.literal('changes').optional() })
      .parse(req.query)
    // A writer may remove a run or change several decisions together after
    // the candidate lookup. Read the entire evidence list at one point in time.
    const result = readSnapshot<LinkedRuns>(() => {
      const c = catalog(directory)
      const target = c.byId.get(nodeId)
      if (!target?.revision) return { runs: [] }
      const runs: LinkedRuns['runs'] = []
      const pending =
        include && target.type === 'document' ? ([] as NonNullable<LinkedRuns['changes']>) : undefined
      for (const name of records.linked(nodeId, target.revision, !!pending)) {
        const run = load(name)
        const changes = pending ? new Set<string>() : undefined
        const match = confirmed([run], c, { only: nodeId, changes }).get(nodeId)
        if (changes?.size) pending?.push({ run: run.run, revision: run.revision, labels: [...changes] })
        if (match)
          runs.push({
            run: run.run,
            revision: run.revision,
            labels: [...match.labels],
            count: match.samples.size,
          })
      }
      return { runs, ...(pending && { changes: pending }) }
    })
    res.json(result)
  })
  router.post('/', (req, res) => {
    const { view } = writeQuery.parse(req.query)
    const input = (view === 'group' ? filteredGroupEdit : edit).parse(req.body)
    if (input.queueEntityId && !view) throw Error('实体筛选仅适用于单样本复核')
    if (view === 'sample' && !input.sampleId) throw Error('样本不属于当前批次')
    const k = tagKey(input.label)
    db.exec('BEGIN IMMEDIATE')
    let result: TagGroup
    try {
      const run = load(input.run)
      if (run.revision !== input.runRevision) throw reviewConflict()
      const c = catalog(directory)
      const target = input.nodeId ? c.byId.get(input.nodeId) : undefined
      const requested = view === 'sample' ? input.sampleId : undefined
      const projected = requested ? sampleProjection(run, requested) : undefined
      // Ordinary overrides only touch one sample. Keep the full ordering for
      // accept (which extends a shared scope) and full-group responses.
      const single = projected && input.action !== 'accept' ? projected : undefined
      const group = single ? single.groups.get(k) : collectTags(run.run, run.samples, new Set([k])).get(k)
      if (!group) throw Error(single ? '该样本未包含此标签，请刷新后重试' : '批次中没有该本体标签')
      if (input.sampleId && !group.sampleIds.includes(input.sampleId))
        throw Error('该样本未包含此标签，请刷新后重试')
      if (input.nodeId && !target && !view) throw Error('关联实体不存在，请刷新后重试')
      if (input.nodeRevision && target?.revision !== input.nodeRevision)
        throw Object.assign(Error('实体已变更，请重新核对'), { status: 409 })
      // Another operator can change the entity on a different label without
      // changing the current label's revision. Recheck under the write lock.
      if (input.queueEntityId && input.sampleId) {
        // A group response still has a single sample as its filter anchor.
        // Its siblings and the other run cannot satisfy that prerequisite.
        const anchor = projected ?? sampleProjection(run, input.sampleId)
        if (!hasConfirmedEntity(sampleGroups(anchor, c), input.sampleId, input.queueEntityId))
          throw reviewConflict()
      }
      const { decision, exceptions } = records.write(
        single?.source ?? run,
        k,
        input,
        res.locals.user,
        group.sampleIds,
        origins.clock(run.run),
        (id) => c.byId.get(id)?.revision,
        requested,
      )
      if (projected) {
        const { source, groups } = projected
        result = describe(groups.get(k)!, source, c, decision, exceptions)
      } else result = describe(group, run, c, decision, exceptions)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    res.json(result)
  })
  return { router, preview, checkDocument }
}
