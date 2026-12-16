// node --experimental-transform-types scripts/verify-evidence-ontology.ts [--baseline]
// --baseline limits the test to APIs available before sample-level decisions.
// All requests use the disposable loopback service from the HTTP test fixture.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { ReviewedTags, ConfirmedTags, LinkedRuns, TagGroup, TagReport } from '../evidenceOntology.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'
import { environment } from '../tests/httpFixture.ts'

const baseline = process.argv[2] === '--baseline'
assert.equal(process.argv.length, baseline ? 3 : 2, 'Only --baseline is supported')
const route = '/evidence/ontology'
const entities = '/knowledge/ontology/nodes'
const size = 2000
const shared = ['核验配送', '核验物流', '核验优先']
type Exception = { nodeId?: string; outdated?: boolean }
type Run = {
  name: string
  revision: string
  rows: { id: string; labels: string[] }[]
  defaults: Map<string, string>
  exceptions: Map<string, Map<string, Exception>>
  pending: Map<string, Set<string>>
}
type Expected = { ids: Set<string>; labels: Set<string> }
const unique = (run: string, i: number, slot: number) => run + '-' + i + '-' + slot
const bytes = (doc: unknown) => Buffer.byteLength(JSON.stringify(doc), 'utf8')
const sorted = (items: Iterable<string>) => [...items].sort()

// Keep the ground truth independent of ontologyReports, effectiveTag, label
// parsing and SQL. Add each sample only once, regardless of overlap.
function expected(run: Run, target: string, stale: Set<string>): Expected {
  const ids = new Set<string>(),
    labels = new Set<string>()
  for (const row of run.rows) {
    for (const label of row.labels) {
      const edit = run.exceptions.get(label)?.get(row.id)
      if (edit ? edit.outdated : run.pending.get(label)?.has(row.id)) continue
      const selected = edit ? edit.nodeId : run.defaults.get(label)
      if (selected !== target || stale.has(target)) continue
      ids.add(row.id)
      labels.add(label)
    }
  }
  return { ids, labels }
}

test('high-cardinality ontology reverse lookups agree with per-sample truth', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const ontology = baseline ? undefined : await import('../evidenceOntology.ts')
  let requests = 2 // The fixture logs in the administrator and one guest.
  const call = <T>(path: string, body?: unknown, status = 200, method?: string): Promise<T> => {
    assert.ok(++requests <= 100, 'Request budget exceeded')
    return admin.call(path, body, status, method)
  }
  async function entity(name: string) {
    const graph = await call<Ontology>(entities, { type: 'product', name })
    const node = graph.nodes.find((item) => item.name === name && item.type === 'product')
    assert.ok(node?.revision)
    return node
  }
  const core = await entity('基础件'),
    premium = await entity('优先件'),
    alternate = await entity('特殊件')
  const nodes = [core, premium, alternate]
  const stale = new Set<string>()
  const metadata = new Map<string, OntologyNode>()
  const runs: Run[] = []
  const groups = new Map<string, TagGroup>()
  const counts: Record<string, Record<string, number[]>> = {}
  const increment: Record<string, number> = {}
  const jsonBytes: Record<string, { full: number; reviewed: number; confirmed: number }> = {}
  const groupKey = (r: Run, label: string) => r.name + ':' + label

  async function upload(name: string, periods: number[]): Promise<Run> {
    // Both runs deliberately share public sample IDs, but not internal UUIDs.
    // Nine or more distinct fillers per sample force high tag cardinality.
    const data = Array.from({ length: size }, (_, i) => ({
      sampleId: 'S-' + i,
      ontologyTags: Array.from({ length: 12 }, (_, slot) =>
        slot < periods.length && i % periods[slot] === 0 ? shared[slot] : unique(name, i, slot),
      ),
    }))
    let report: EvidenceReport | undefined
    for (let offset = 0; offset < size; offset += 1000) {
      const batch = await call<{ report: EvidenceReport; added: number }>('/evidence/import', {
        run: name,
        rows: data.slice(offset, offset + 1000),
      })
      assert.equal(batch.added, 1000)
      report = batch.report
    }
    assert.ok(report)
    assert.equal(report.run.count, size)
    const lookup = new Map(report.a.map((s) => [s.data.sampleId, s]))
    const rows = data.map((row) => {
      const sample = lookup.get(row.sampleId)
      assert.ok(sample)
      assert.equal(sample.data.ontologyTags, row.ontologyTags.join('|'))
      return { id: sample.id, labels: row.ontologyTags }
    })
    const run: Run = {
      name,
      revision: report.run.revision,
      rows,
      defaults: new Map(),
      exceptions: new Map(),
      pending: new Map(),
    }
    runs.push(run)
    return run
  }

  function checkDecision(run: Run, group: TagGroup) {
    const target = run.defaults.get(group.label)
    assert.equal(group.nodeId, target)
    assert.equal(group.status, target ? 'confirmed' : 'unmatched')
    const outside = run.pending.get(group.label)
    assert.deepEqual(sorted(group.pendingSampleIds ?? []), sorted(outside ?? []))
    const edits = run.exceptions.get(group.label)
    if (ontology && outside) {
      for (const id of group.sampleIds) {
        const needsReview: boolean = outside.has(id) && !edits?.has(id)
        assert.equal(ontology.needsTagReview(group, id), needsReview)
        if (needsReview) assert.equal(ontology.effectiveTag(group, id).status, 'stale')
      }
    }
    if (!edits?.size) {
      assert.ok(!Object.hasOwn(group, 'overrides'))
      return
    }
    assert.equal(group.overrides?.length, edits.size)
    assert.deepEqual(sorted(group.overrides!.map((e) => e.sampleId)), sorted(edits.keys()))
    for (const entry of group.overrides!) {
      const { nodeId, outdated }: Exception = edits.get(entry.sampleId)!
      assert.equal(entry.nodeId, nodeId)
      const expired: boolean = !!outdated || (!!nodeId && stale.has(nodeId))
      assert.equal(entry.status, expired ? 'stale' : nodeId ? 'confirmed' : 'ignored')
      assert.equal(entry.by, 'admin')
      assert.ok(entry.at > 0)
    }
  }
  async function full(query: string) {
    const report = await call<TagReport>(query)
    assert.equal(report.runRevision, runs[0].revision)
    assert.equal(report.otherRevision, runs[1]?.revision)
    for (const node of report.nodes) metadata.set(node.id, node)
    const membership = new Map<string, string[]>()
    for (const run of runs)
      for (const row of run.rows)
        for (const label of row.labels) {
          const key = groupKey(run, label)
          const ids = membership.get(key) ?? []
          ids.push(row.id)
          membership.set(key, ids)
        }
    assert.equal(report.groups.length, membership.size)
    for (const group of report.groups) {
      const run = runs.find((r) => r.name === group.run)
      assert.ok(run)
      const key = groupKey(run, group.label)
      const ids = membership.get(key)
      assert.ok(ids, key)
      assert.deepEqual(sorted(group.sampleIds), sorted(ids), key)
      membership.delete(key)
      if (shared.includes(group.label) || run.exceptions.has(group.label) || run.defaults.has(group.label)) {
        const prior = groups.get(key)
        if (prior) assert.equal(group.revision, prior.revision, key)
        checkDecision(run, group)
        groups.set(key, group)
      } else assert.ok(!group.pendingSampleIds?.length)
    }
    assert.equal(membership.size, 0)
    return report
  }

  async function edit(
    run: Run,
    label: string,
    action: 'confirm' | 'ignore' | 'reset',
    node?: OntologyNode,
    index?: number,
  ) {
    const key = groupKey(run, label)
    const previous = groups.get(key)
    assert.ok(previous)
    const row = index === undefined ? undefined : run.rows[index]
    if (row) assert.ok(row.labels.includes(label))
    const payload = {
      run: run.name,
      runRevision: run.revision,
      label,
      revision: previous.revision,
      action,
      ...(node && { nodeId: node.id, nodeRevision: metadata.get(node.id)?.revision }),
      ...(row && { sampleId: row.id }),
    }
    const group = await call<TagGroup>(route, payload)
    assert.ok(group.revision && group.revision !== previous.revision)
    assert.equal(group.run, run.name)
    assert.equal(group.label, label)
    assert.deepEqual(sorted(group.sampleIds), sorted(previous.sampleIds))
    if (!row) {
      assert.ok(node)
      run.defaults.set(label, node.id)
      run.pending.delete(label)
    } else {
      const edits = run.exceptions.get(label) ?? new Map<string, Exception>()
      if (action === 'reset') assert.ok(edits.delete(row.id))
      else edits.set(row.id, { nodeId: node?.id })
      run.exceptions.set(label, edits)
    }
    checkDecision(run, group)
    groups.set(key, group)
    return payload
  }

  async function check(stage: string, projection = false) {
    const values: Record<string, number[]> = {}
    const idsByNode = new Map<string, string[]>()
    for (const node of nodes) {
      const links = await call<LinkedRuns>(route + '/links?nodeId=' + node.id)
      const truth = runs.map((r) => expected(r, node.id, stale))
      values[node.name] = truth.map((s) => s.ids.size)
      const linked = truth.flatMap((s, i) =>
        s.ids.size
          ? [{ run: runs[i].name, revision: runs[i].revision, count: s.ids.size, labels: sorted(s.labels) }]
          : [],
      )
      assert.deepEqual(
        links.runs
          .map((s) => ({ ...s, labels: sorted(s.labels) }))
          .sort((a, b) => a.run.localeCompare(b.run)),
        linked,
        stage + ' ' + node.name,
      )
      const ids = truth.flatMap((s) => [...s.ids])
      if (ids.length) idsByNode.set(node.id, sorted(ids))
    }
    counts[stage] = values
    if (!projection) return
    const query = route + '?run=A' + (runs.length === 2 ? '&other=B' : '')
    const complete = await full(query)
    const review = await call<ReviewedTags>(query + '&view=reviewed')
    const source = await call<EvidenceReport>(query.replace('/ontology?', '/report?'))
    assert.ok(ontology)
    const hydrated = ontology.hydrateTagReport(review, source)
    assert.equal(hydrated.groups.length, complete.groups.length)
    for (const [i, group] of hydrated.groups.entries())
      assert.deepEqual(group, complete.groups[i], stage + ' row ' + i)
    assert.deepEqual(hydrated.nodes, complete.nodes)
    assert.equal(hydrated.truncated, complete.truncated)
    assert.equal(review.groups.length, complete.groups.filter((g) => g.revision).length)
    const compact = await call<ConfirmedTags>(query + '&view=confirmed')
    assert.equal(compact.runRevision, runs[0].revision)
    assert.equal(compact.otherRevision, runs[1]?.revision)
    assert.deepEqual(sorted(compact.nodes.map((n) => n.id)), sorted(idsByNode.keys()), stage)
    for (const item of compact.nodes) {
      const node = metadata.get(item.id)!
      assert.deepEqual(
        { ...item, sampleIds: sorted(item.sampleIds) },
        {
          id: node.id,
          name: node.name,
          type: node.type,
          source: node.source,
          sampleIds: idsByNode.get(node.id),
        },
        stage + ' ' + node.name,
      )
    }
    jsonBytes[stage] = { full: bytes(complete), reviewed: bytes(review), confirmed: bytes(compact) }
  }
  async function defaults(run: Run) {
    await edit(run, shared[0], 'confirm', core)
    await edit(run, shared[1], 'confirm', core)
    await edit(run, shared[2], 'confirm', premium)
  }
  const a = await upload('A', [2, 3, 5])
  await full(route + '?run=A')
  await defaults(a)
  await check('single', !baseline)
  const b = await upload('B', [3, 4, 7])
  assert.equal(new Set(runs.flatMap((r) => r.rows.map((s) => s.id))).size, size * 2)
  await full(route + '?run=A&other=B')
  await defaults(b)
  await check('paired')
  if (!baseline) {
    // A[0] still reaches core by its other label. A[2] loses core entirely.
    const previous = await edit(a, shared[0], 'confirm', alternate, 0)
    await call(route, { ...previous, sampleId: a.rows[2].id }, 409)
    await edit(a, shared[0], 'confirm', alternate, 2)
    await edit(a, shared[1], 'ignore', undefined, 3)
    await edit(a, shared[0], 'ignore', undefined, 6)
    await edit(a, shared[2], 'ignore', undefined, 0)
    await edit(b, shared[0], 'confirm', alternate, 3)
    await edit(b, shared[1], 'ignore', undefined, 12)
    await edit(b, shared[2], 'ignore', undefined, 7)
    await check('overrides')
    await edit(a, shared[2], 'reset', undefined, 0)
    await edit(b, shared[1], 'reset', undefined, 12)
    await check('reset')
  }
  await reopenWorkspace()
  await check('restart', !baseline)
  assert.deepEqual(counts.restart, baseline ? counts.paired : counts.reset)
  if (!baseline) {
    // The reassigned node changes while the defaults stay valid. Stale
    // overrides must still mask those defaults until a reviewer resolves them.
    await call(
      entities + '/' + alternate.id,
      { name: '特殊件修订版', type: alternate.type, revision: alternate.revision },
      200,
      'PUT',
    )
    stale.add(alternate.id)
    await check('stale', true)
    await edit(a, shared[0], 'reset', undefined, 2)
    await check('restored')
    assert.equal(counts.restored[core.name][0], counts.stale[core.name][0] + 1)

    // Change only A. Its public sample IDs also exist in B. A[1] has no
    // reviewed labels, A[2] inherits, A[4] was reassigned, A[6] was ignored,
    // and A[10] inherits two defaults. A[8]'s reassignment must survive.
    const old = await edit(a, shared[0], 'confirm', premium, 4)
    await edit(a, shared[0], 'confirm', premium, 8)
    const changed = [1, 2, 4, 6, 10]
    const delta = await call<{ report: EvidenceReport; added: number; updated: number; unchanged: number }>(
      '/evidence/import',
      {
        run: a.name,
        rows: changed.map((i) => ({ sampleId: 'S-' + i, responseMs: 100 + i })),
      },
    )
    assert.deepEqual([delta.added, delta.updated, delta.unchanged], [0, changed.length, 0])
    assert.notEqual(delta.report.run.revision, a.revision)
    a.revision = delta.report.run.revision
    const samples = new Map(delta.report.a.map((s) => [s.data.sampleId, s]))
    for (const [i, row] of a.rows.entries()) {
      const sample = samples.get('S-' + i)
      assert.equal(sample?.id, row.id)
      assert.equal(sample?.data.responseMs, changed.includes(i) ? 100 + i : undefined)
      if (!changed.includes(i)) continue
      for (const label of row.labels) {
        if (!a.defaults.has(label)) continue
        const pending = a.pending.get(label) ?? new Set<string>()
        pending.add(row.id)
        a.pending.set(label, pending)
        const override = a.exceptions.get(label)?.get(row.id)
        if (override) override.outdated = true
      }
    }
    await check('incremental', true)
    increment.updatedA = delta.updated
    for (const label of shared) {
      increment[label] = groups.get(groupKey(a, label))!.pendingSampleIds?.length ?? 0
    }
    // Send the latest decision token but an obsolete batch revision.
    await call(route, { ...old, revision: groups.get(groupKey(a, old.label))!.revision }, 409)
    await reopenWorkspace()
    await check('incrementalRestart', true)
    assert.deepEqual(counts.incrementalRestart, counts.incremental)

    // A fresh exception can mask a pending default. Renewing that default
    // must not revive the two expired exceptions or touch the other labels.
    await edit(a, shared[0], 'confirm', premium, 10)
    await edit(a, shared[0], 'confirm', core)
    await check('reconfirmed', true)
    await edit(a, shared[0], 'reset', undefined, 4)
    await check('exceptionReleased')
    assert.equal(counts.exceptionReleased[core.name][0], counts.reconfirmed[core.name][0] + 1)

    // A and B are at their sample cap. Use a small third batch for the
    // previously unseen sample and a new label on an existing sample.
    const run = 'C',
      label = '核验新增'
    const row = (i: number) => ({ sampleId: 'S-' + i, ontologyTags: label })
    const seed = await call<{ report: EvidenceReport }>('/evidence/import', {
      run,
      rows: [row(0), row(1), { ...row(2), ontologyTags: '初始' }],
    })
    await call(route, { run, label, revision: null, runRevision: seed.report.run.revision, action: 'ignore' })
    const addition = await call<{ report: EvidenceReport; added: number; updated: number }>(
      '/evidence/import',
      { run, rows: [{ sampleId: 'S-1', responseMs: 55 }, row(2), row(3)] },
    )
    assert.deepEqual([addition.added, addition.updated], [1, 2])
    const ignored = await call<ReviewedTags>(route + '?run=C&view=reviewed')
    assert.equal(ignored.groups.length, 1)
    assert.equal(ignored.groups[0].status, 'ignored')
    const pending = addition.report.a.filter((s) => s.data.sampleId !== 'S-0').map((s) => s.id)
    assert.equal(pending.length, 3)
    assert.deepEqual(sorted(ignored.groups[0].pendingSampleIds ?? []), sorted(pending))
    increment.newSampleProbePending = pending.length
  }
  console.log(
    JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      mode: baseline ? 'baseline' : 'overrides',
      requests,
      runs: runs.length,
      samplesPerRun: size,
      tagsPerSample: 12,
      ...(!baseline && { increment }),
      counts,
      uncompressedUtf8JsonBytes: jsonBytes,
    }),
  )
})
