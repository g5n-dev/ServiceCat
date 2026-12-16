// node --experimental-transform-types scripts/verify-evidence-queue.ts
// Disposable loopback fixture. Compare decoded HTTP response bodies, not timings.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import type { EvidenceReport } from '../evidence.ts'
import { unpackQueue, type CompactQueue } from '../evidenceCompact.ts'
import {
  effectiveTag,
  type ConfirmedTags,
  type TagCounts,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { environment } from '../tests/httpFixture.ts'

const route = '/evidence/ontology'
const entities = '/knowledge/ontology/nodes'
const size = 2000
const canary = 'PRIVATE-'
const external = (i: number) => canary + 'id-' + i
const common = Array.from({ length: 10 }, (_, i) => canary + 'tag-' + i)
const key = (run: string, label: string) => run + '/' + label.toLowerCase()
const counts = (unreviewed = 0, stale = 0, confirmed = 0, ignored = 0): TagCounts => ({
  unreviewed,
  stale,
  confirmed,
  ignored,
})
type Batch = { run: string; revision: string; samples: { id: string; labels: string[] }[] }

// Walk the input samples, not the queue or the confirmed node index. An
// entity may be reached by several labels, but must list each sample once.
function reference(full: TagReport, batches: Batch[]) {
  const groups = new Map(
    full.groups.map((g) => [key(g.run, g.label), { group: g, members: new Set(g.sampleIds) }]),
  )
  assert.equal(groups.size, full.groups.length)
  const matches = new Map<string, Set<string>>()
  const queue: Record<string, TagCounts> = {}
  const totals = counts()
  for (const { run, samples } of batches) {
    for (const { id, labels } of samples) {
      if (!labels.length) continue
      assert.ok(!Object.hasOwn(queue, id))
      const row = counts()
      for (const label of labels) {
        const match = groups.get(key(run, label))
        assert.ok(match)
        assert.ok(match.members.delete(id))
        const { status, nodeId } = effectiveTag(match.group, id)
        switch (status) {
          case 'confirmed': {
            assert.ok(nodeId)
            const ids = matches.get(nodeId) ?? new Set<string>()
            ids.add(id)
            matches.set(nodeId, ids)
            row.confirmed++
            break
          }
          case 'stale':
            row.stale++
            break
          case 'ignored':
            row.ignored++
            break
          default:
            row.unreviewed++
        }
      }
      for (const field of Object.keys(row) as (keyof TagCounts)[]) totals[field] += row[field]
      queue[id] = row
    }
  }
  for (const { members } of groups.values()) assert.equal(members.size, 0)
  return { queue, matches, totals }
}

// Only UUID prefixes unique across BOTH batches can stand for a sample.
// Check the wire representation separately: unpacking alone could silently
// discard accidental extra fields or an unneeded all-unreviewed record.
function verifyCompact(
  packet: CompactQueue,
  report: EvidenceReport,
  extended: ConfirmedTags,
  truth: Record<string, TagCounts>,
) {
  const frequency = new Map<string, number>()
  for (const { id } of [...report.a, ...report.b]) {
    const prefix = id.slice(0, 8)
    frequency.set(prefix, (frequency.get(prefix) ?? 0) + 1)
  }
  const ref = (id: string) => (frequency.get(id.slice(0, 8)) === 1 ? id.slice(0, 8) : id)
  const sparse: Record<string, number[]> = {}
  for (const [id, { stale, confirmed, ignored }] of Object.entries(truth)) {
    if (stale || confirmed || ignored) sparse[ref(id)] = [stale, confirmed, ignored]
  }
  assert.deepEqual(packet, {
    layout: 'compact',
    runRevision: report.run.revision,
    ...(report.other && { otherRevision: report.other.revision }),
    size: Object.keys(sparse).length,
    counts: sparse,
    nodes: extended.nodes.map(({ sampleIds, ...node }) => ({ ...node, refs: sampleIds.map(ref) })),
  })
  const restored = unpackQueue(packet, report)
  assert.ok(restored.queue)
  assert.deepEqual({ ...restored, queue: { ...restored.queue } }, extended)
}

const sizes = (confirmed: number, withQueue: number, compact: number) => ({
  confirmed,
  withQueue,
  extra: withQueue - confirmed,
  compact,
  compactMinusConfirmed: compact - confirmed,
  savedVsQueue: withQueue - compact,
})

test('复核队列逐样本对照 A/B 全量标签及实体索引，记录同一快照的额外响应字节', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  let requests = 2 // fixture login and guest
  const measurements: Record<string, ReturnType<typeof sizes> & { rows: number; totals: TagCounts }> = {}
  const gzip: Record<string, ReturnType<typeof sizes>> = {}
  const reports = new Map<string, EvidenceReport>()
  const call = <T>(path: string, body: unknown, status = 200, method?: string): Promise<T> => {
    requests++
    return admin.call(path, body, status, method)
  }
  async function read<T>(path: string) {
    requests++
    const response = await admin.download('/api' + path)
    assert.equal(response.status, 200, path)
    const raw = new Uint8Array(await response.arrayBuffer())
    return { data: JSON.parse(new TextDecoder().decode(raw)) as T, bytes: raw.byteLength, raw }
  }
  async function check(stage: string, main: Batch, other?: Batch) {
    const query = route + '?run=' + main.run + (other ? '&other=' + other.run : '')
    const { data: full } = await read<TagReport>(query)
    assert.equal(full.runRevision, main.revision)
    assert.equal(full.otherRevision, other?.revision)
    const plain = await read<ConfirmedTags>(query + '&view=confirmed')
    const extended = await read<ConfirmedTags>(query + '&view=confirmed&queue=1')
    const compact = await read<CompactQueue>(query + '&view=confirmed&queue=1&layout=compact')
    // Each view uses the same report already needed by the comparison page.
    // Invalidate after an import or side swap; never include it in a single
    // layout's transfer budget.
    const snapshot = [query, main.revision, other?.revision].join(':')
    let report = reports.get(snapshot)
    if (!report) {
      report = (await read<EvidenceReport>(query.replace('/ontology?', '/report?'))).data
      assert.equal(report.run.revision, main.revision)
      assert.equal(report.other?.revision, other?.revision)
      reports.set(snapshot, report)
    }
    const { queue, ...original } = extended.data
    assert.ok(queue)
    assert.deepEqual(original, plain.data)
    assert.ok(
      !JSON.stringify([extended.data, compact.data]).toUpperCase().includes(canary),
      'external IDs, labels, candidates or messages leaked',
    )
    const expected = reference(full, other ? [main, other] : [main])
    verifyCompact(compact.data, report, extended.data, expected.queue)
    assert.equal(Object.keys(queue).length, Object.keys(expected.queue).length)
    for (const [id, row] of Object.entries(expected.queue))
      assert.deepEqual(queue[id], row, stage + ' / ' + id)
    const nodes = Array.from(expected.matches, ([id, ids]) => {
      const node = full.nodes.find((n) => n.id === id)
      assert.ok(node)
      return { id, name: node.name, type: node.type, source: node.source, sampleIds: [...ids].sort() }
    })
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    assert.deepEqual(
      {
        ...original,
        nodes: original.nodes.map((n) => ({ ...n, sampleIds: [...n.sampleIds].sort() })).sort(byId),
      },
      {
        runRevision: main.revision,
        ...(other && { otherRevision: other.revision }),
        nodes: nodes.sort(byId),
      },
    )
    measurements[stage] = {
      ...sizes(plain.bytes, extended.bytes, compact.bytes),
      rows: Object.keys(queue).length,
      totals: expected.totals,
    }
    // Equal local compression settings. This is not an HTTP transfer measurement.
    const compressed = (raw: Uint8Array) => gzipSync(raw, { level: 6 }).byteLength
    gzip[stage] = sizes(compressed(plain.raw), compressed(extended.raw), compressed(compact.raw))
    return { queue, full }
  }
  async function node(name: string, type = 'product') {
    const graph = await call<Ontology>(entities, { name, type })
    const target = graph.nodes.find((n) => n.type === type && n.name === name)
    assert.ok(target?.revision)
    return target
  }
  const core = await node('基础服务'),
    expiring = await node('即将更名的服务')
  await node(common[8])
  await node(common[8], 'concept')
  await node(common[9])

  async function upload(run: string, tagged = true): Promise<Batch> {
    // A and B share external sample IDs, but never an internal UUID. Two
    // high-cardinality labels per sample have no entry in the decision store.
    const input = Array.from({ length: tagged ? size : 2 }, (_, i) => {
      const labels = tagged
        ? [...common.map((s) => (i % 2 ? s.toLowerCase() : s)), canary + 'x' + i, canary + 'y' + i]
        : []
      return { sampleId: external(i), userText: canary + run + '-text-' + i, ontologyTags: labels }
    })
    let report: EvidenceReport | undefined
    for (let start = 0; start < input.length; start += 1000) {
      const rows = input.slice(start, start + 1000)
      const batch = await call<{ added: number; report: EvidenceReport }>('/evidence/import', { run, rows })
      assert.equal(batch.added, rows.length)
      report = batch.report
    }
    assert.ok(report)
    assert.equal(report.a.length, input.length)
    const samples = report.a.map(({ id, data }, i) => {
      const row = input[i]
      assert.equal(data.sampleId, row.sampleId)
      assert.equal(data.ontologyTags ?? '', row.ontologyTags.join('|'))
      return { id, labels: row.ontologyTags }
    })
    return { run, revision: report.run.revision, samples }
  }
  const a = await upload('A'),
    b = await upload('B'),
    empty = await upload('C', false)
  const initial = await check('unreviewed', a, b)
  assert.deepEqual(measurements.unreviewed.totals, counts(size * 2 * 12))
  const status = (index: number) =>
    initial.full.groups.find((g) => g.run === 'A' && g.label === common[index])?.status
  assert.equal(status(8), 'ambiguous')
  assert.equal(status(9), 'suggested')
  assert.deepEqual((await check('untagged', empty)).queue, {})

  const locks = new Map<string, string>()
  async function edit(
    batch: Batch,
    index: number,
    action: 'confirm' | 'ignore' | 'reset' | 'accept',
    at?: number,
    target = core,
  ) {
    const label = common[index],
      run = batch.run
    const lock = key(run, label)
    const revision = locks.get(lock) ?? null
    const saved = await call<TagGroup>(route + (at === undefined ? '' : '?view=sample'), {
      run,
      runRevision: batch.revision,
      revision,
      label,
      action,
      ...(at !== undefined && { sampleId: batch.samples[at].id }),
      ...(action === 'confirm' && {
        nodeId: target.id,
        nodeRevision: initial.full.nodes.find((n) => n.id === target.id)!.revision,
      }),
    })
    assert.ok(saved.revision && saved.revision !== revision)
    locks.set(lock, saved.revision)
  }
  for (const batch of [a, b]) {
    for (let i = 0; i < 8; i++) {
      const approve = i < (batch === a ? 5 : 4)
      await edit(batch, i, approve ? 'confirm' : 'ignore', undefined, batch === a && i >= 3 ? expiring : core)
    }
  }
  await edit(a, 0, 'ignore', 0)
  await edit(a, 5, 'confirm', 1)
  await edit(a, 8, 'confirm', 2)
  await edit(a, 9, 'ignore')
  await edit(a, 9, 'reset')
  await edit(b, 0, 'ignore', 1)
  await edit(b, 6, 'confirm', 2)
  const row = (queue: Record<string, TagCounts>, batch: Batch, i: number) => queue[batch.samples[i].id]
  const defaults = await check('reviewed', a, b)
  assert.deepEqual(row(defaults.queue, a, 0), counts(4, 0, 4, 4))
  assert.deepEqual(row(defaults.queue, a, 1), counts(4, 0, 6, 2))
  assert.deepEqual(row(defaults.queue, a, 2), counts(3, 0, 6, 3))
  assert.deepEqual(row(defaults.queue, b, 1), counts(4, 0, 3, 5))

  // Opposite halves of the same public key space change in the two runs.
  for (const batch of [a, b]) {
    const rows = Array.from({ length: size / 2 }, (_, i) => ({
      sampleId: external(2 * i + (batch === a ? 0 : 1)),
      responseMs: i,
    }))
    const result = await call<{ updated: number; report: EvidenceReport }>('/evidence/import', {
      run: batch.run,
      rows,
    })
    assert.equal(result.updated, size / 2)
    assert.notEqual(result.report.run.revision, batch.revision)
    batch.revision = result.report.run.revision
  }
  const pending = await check('incremental', a, b)
  assert.deepEqual(row(pending.queue, a, 0), counts(4, 8))
  assert.deepEqual(row(pending.queue, a, 2), counts(3, 9))
  assert.deepEqual(row(pending.queue, b, 0), counts(4, 0, 4, 4))
  assert.deepEqual(row(pending.queue, b, 1), counts(4, 8))
  await edit(a, 1, 'accept', 0)
  await edit(a, 0, 'reset', 0)
  await edit(a, 0, 'accept', 0)
  await edit(a, 5, 'ignore', 0)
  await edit(b, 3, 'accept', 1)
  const accepted = await check('accepted', a, b)
  assert.deepEqual(row(accepted.queue, a, 0), counts(4, 5, 2, 1))
  assert.deepEqual(row(accepted.queue, b, 1), counts(4, 7, 1))
  await call(
    entities + '/' + expiring.id,
    { name: '已更名的服务', type: expiring.type, revision: expiring.revision },
    200,
    'PUT',
  )
  const stale = await check('entityChanged', a, b)
  assert.deepEqual(row(stale.queue, a, 1), counts(4, 2, 4, 2))
  await reopenWorkspace()
  const reversed = await check('restartBA', b, a)
  assert.deepEqual(reversed.queue, stale.queue)
  const left = await check('singleA', a),
    right = await check('singleB', b)
  assert.deepEqual({ ...left.queue, ...right.queue }, stale.queue)
  assert.deepEqual((await check('AandUntagged', a, empty)).queue, left.queue)
  // A mixed batch must still omit the untagged member. Repeated spellings
  // of the new tag contribute once and don't inherit A/B's decisions.
  const addition = await call<{ report: EvidenceReport; updated: number }>('/evidence/import', {
    run: empty.run,
    rows: [{ sampleId: external(0), ontologyTags: [common[0], common[0].toLowerCase()] }],
  })
  assert.equal(addition.updated, 1)
  const mixed = {
    ...empty,
    revision: addition.report.run.revision,
    samples: [{ id: empty.samples[0].id, labels: [common[0]] }, empty.samples[1]],
  }
  assert.deepEqual((await check('mixed', mixed)).queue, { [empty.samples[0].id]: counts(1) })
  await guest.call(route + '?run=A&other=B&view=confirmed&queue=1', undefined, 403)
  await guest.call(route + '?run=A&other=B&view=confirmed&queue=1&layout=compact', undefined, 403)
  requests += 2
  assert.ok(requests <= 100)
  console.log(
    JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      requests,
      samplesPerTaggedRun: size,
      labelsPerSample: 12,
      untaggedControl: empty.samples.length,
      uncompressedUtf8JsonBytes: measurements,
      localGzipLevel6Bytes: gzip,
    }),
  )
})
