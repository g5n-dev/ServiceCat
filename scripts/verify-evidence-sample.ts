// node --experimental-transform-types scripts/verify-evidence-sample.ts
// Disposable loopback workspace. Only compare response bodies, never elapsed time.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport, Sample } from '../evidence.ts'
import { hydrateTagReport, type ReviewedTags, type TagGroup, type TagReport } from '../evidenceOntology.ts'
import { environment } from '../tests/httpFixture.ts'

const route = '/evidence/ontology'
const compact = route + '?view=sample'
const labels = Array.from({ length: 12 }, (_, i) => (i === 0 ? 'SLA' : '共享核验标签-' + i))
const size = 2000
const focus = 26
const marker = 'PRIVATE-CANARY-'
const external = (i: number) => marker + i
const bytes = (doc: unknown) => Buffer.byteLength(JSON.stringify(doc), 'utf8')
const order = (run: string, i: number) =>
  labels.map((_, j) => {
    const label = labels[(j + i + (run === 'A' ? 0 : 3)) % labels.length]
    return i ? label.toLowerCase() : label
  })
const group = (report: TagReport, run: string, label: string) => {
  const result = report.groups.find((g) => g.run === run && g.label.toLowerCase() === label.toLowerCase())
  assert.ok(result, run + ' / ' + label)
  return result
}

// Independent projection of the legacy response. Preserve the sibling lock
// even when no exception or pending membership remains for this sample.
function isolate(g: TagGroup, id: string, spelling: string): TagGroup {
  const { sampleIds, pendingSampleIds, overrides, ...rest } = g
  assert.ok(sampleIds.includes(id))
  const mine = overrides?.filter((e) => e.sampleId === id)
  return {
    ...rest,
    label: spelling,
    sampleIds: [id],
    ...(pendingSampleIds?.includes(id) && { pendingSampleIds: [id] }),
    ...(mine?.length && { overrides: mine }),
  }
}

test('单样本读取与复核在两侧均等价于完整批次和已复核视图，不泄露其他样本', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  let requests = 2 // fixture login and guest
  async function post<T>(path: string, body: unknown, status = 200): Promise<T> {
    requests++
    return admin.call(path, body, status)
  }
  async function get<T>(path: string) {
    requests++
    const res = await admin.download('/api' + path)
    assert.equal(res.status, 200, path)
    const raw = await res.arrayBuffer()
    return { data: JSON.parse(new TextDecoder().decode(raw)) as T, bytes: raw.byteLength }
  }
  async function upload(run: string) {
    let report: EvidenceReport | undefined
    for (let start = 0; start < size; start += 1000) {
      const rows = Array.from({ length: 1000 }, (_, offset) => {
        const i = start + offset
        return { sampleId: external(i), userText: marker + run + '-text-' + i, ontologyTags: order(run, i) }
      })
      const batch = await post<{ report: EvidenceReport; added: number }>('/evidence/import', { run, rows })
      assert.equal(batch.added, rows.length)
      report = batch.report
    }
    assert.ok(report)
    assert.equal(report.run.count, size)
    return report
  }
  // Use the same external keys on A and B, with a different label order and
  // opposite changed subsets. All assertions below use internal UUIDs.
  for (const name of [labels[11], '核验替代项'])
    await post('/knowledge/ontology/nodes', { name, type: 'product' })
  const a = await upload('A'),
    b = await upload('B')
  const initial = (await get<TagReport>(route + '?run=A&other=B')).data
  const entity = (name: string) => {
    const node = initial.nodes.find((n) => n.name === name)
    assert.ok(node?.revision)
    return { nodeId: node.id, nodeRevision: node.revision }
  }
  const first = entity(labels[11]),
    second = entity('核验替代项')
  const ids = new Set([...a.a, ...b.a].map((s) => s.id))
  assert.equal(ids.size, size * 2)
  function privateCheck(data: unknown, id: string) {
    const json = JSON.stringify(data)
    assert.ok(!json.includes(marker), 'sample payload must not include public identifiers or message text')
    for (const [token] of json.matchAll(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g))
      assert.ok(!ids.has(token) || token === id, 'another sample UUID escaped the projection')
  }
  const key = (s: Sample, doc: EvidenceReport) => ({
    run: doc.run.run,
    runRevision: doc.run.revision,
    sampleId: s.id,
  })
  const url = (s: Sample, doc: EvidenceReport) => route + '/sample?' + new URLSearchParams(key(s, doc))
  async function seed(doc: EvidenceReport, even: boolean) {
    const run = doc.run.run
    const primary = even ? first : second
    const alternate = even ? second : first
    const locks = new Map<string, string | null>()
    async function set(index: number, action: 'confirm' | 'ignore' | 'reset', sampleIndex?: number) {
      const label = labels[index]
      const saved = await post<TagGroup>(route, {
        run,
        runRevision: doc.run.revision,
        label,
        action,
        revision: locks.get(label) ?? null,
        ...(sampleIndex !== undefined && { sampleId: doc.a[sampleIndex].id }),
        ...(action === 'confirm' && (sampleIndex === undefined ? primary : alternate)),
      })
      assert.equal(saved.sampleIds.length, size)
      assert.ok(saved.revision)
      locks.set(label, saved.revision)
    }
    for (let i = 0; i < 10; i++) await set(i, i % 4 === 3 ? 'ignore' : 'confirm')
    await set(10, 'ignore')
    await set(10, 'reset')
    await set(1, 'confirm', focus)
    await set(1, 'ignore', focus + 1)
    await set(2, 'ignore', focus + 2)
    const rows = Array.from({ length: size / 2 }, (_, j) => ({
      sampleId: external(j * 2 + (even ? 0 : 1)),
      responseMs: j,
    }))
    const updated = await post<{ report: EvidenceReport; updated: number }>('/evidence/import', { run, rows })
    assert.equal(updated.updated, size / 2)
    assert.notEqual(updated.report.run.revision, doc.run.revision)
    for (const [i, s] of updated.report.a.entries()) {
      assert.equal(s.id, doc.a[i].id)
      assert.equal(s.data.sampleId, external(i))
      assert.equal(s.data.ontologyTags, order(run, i).join('|'))
    }
    return updated.report
  }
  const left = await seed(a, true),
    right = await seed(b, false)
  const pair = (await get<EvidenceReport>('/evidence/report?run=A&other=B')).data
  async function snapshot(doc: EvidenceReport) {
    const query = route + '?run=' + doc.run.run + (doc.other ? '&other=' + doc.other.run : '')
    const full = await get<TagReport>(query)
    const reviewed = await get<ReviewedTags>(query + '&view=reviewed')
    assert.deepEqual(hydrateTagReport(reviewed.data, doc), full.data)
    return { report: full.data, full: full.bytes, reviewed: reviewed.bytes }
  }
  async function check(doc: EvidenceReport, reference: TagReport, i = focus) {
    const { id } = doc.a[i],
      run = doc.run.run
    const selected = await get<TagReport>(url(doc.a[i], doc))
    privateCheck(selected.data, id)
    assert.deepEqual(selected.data, {
      nodes: reference.nodes,
      truncated: reference.truncated,
      runRevision: doc.run.revision,
      groups: order(run, i).map((label) => isolate(group(reference, run, label), id, label)),
    })
    return selected
  }
  const one = await snapshot(left),
    two = await snapshot(right),
    both = await snapshot(pair)
  const l = await check(left, one.report),
    r = await check(right, two.report)
  for (const side of [one, two]) {
    const run = side === one ? 'A' : 'B'
    assert.deepEqual(
      side.report.groups,
      both.report.groups.filter((g) => g.run === run),
    )
    assert.equal(group(side.report, run, labels[0]).pendingSampleIds?.length, size / 2)
  }
  const sibling = await check(left, both.report, focus + 2)
  await check(right, both.report, focus + 1)
  const at = (report: TagReport, n: number) => group(report, report.groups[0].run, labels[n])
  assert.deepEqual(at(l.data, 0).pendingSampleIds, [left.a[focus].id])
  assert.equal(at(r.data, 0).pendingSampleIds, undefined)
  assert.equal(at(l.data, 1).overrides?.[0].status, 'stale')
  assert.equal(at(r.data, 1).overrides?.[0].status, 'confirmed')
  assert.ok(at(l.data, 10).revision)
  assert.equal(at(l.data, 11).status, 'suggested')
  await admin.call(url(a.a[focus], a), undefined, 409)
  await admin.call(url(b.a[focus], left), undefined, 400)
  requests += 2

  function accept(doc: EvidenceReport, report: TagReport, index: number, i = focus) {
    const { label, revision } = at(report, index)
    return { ...key(doc.a[i], doc), label, revision, action: 'accept' }
  }
  const acceptOne = accept(left, l.data, 0)
  await post(
    compact,
    {
      run: acceptOne.run,
      runRevision: acceptOne.runRevision,
      label: acceptOne.label,
      revision: acceptOne.revision,
      action: 'ignore',
    },
    400,
  )
  const saved = await post<TagGroup>(compact, acceptOne)
  privateCheck(saved, left.a[focus].id)
  assert.notEqual(saved.revision, acceptOne.revision)
  assert.equal(saved.pendingSampleIds, undefined)
  await post(compact, accept(left, sibling.data, 0, focus + 2), 409)
  await post(compact, accept(left, l.data, 1), 409) // a stale exception still masks the default
  const reassigned = await post<TagGroup>(compact, {
    ...accept(left, l.data, 1),
    action: 'confirm',
    ...second,
  })
  privateCheck(reassigned, left.a[focus].id)
  assert.equal(reassigned.overrides?.[0].status, 'confirmed')
  const after = await snapshot(pair)
  const changed = await check(left, after.report)
  assert.deepEqual(at(changed.data, 0), saved)
  assert.deepEqual(at(changed.data, 1), reassigned)
  assert.deepEqual((await check(right, after.report)).data, r.data)
  const neighbor = await check(left, after.report, focus + 2)
  assert.ok(at(neighbor.data, 0).pendingSampleIds)
  assert.equal(at(neighbor.data, 0).revision, saved.revision)
  await reopenWorkspace()
  assert.deepEqual((await check(left, after.report)).data, changed.data)
  assert.deepEqual((await check(right, after.report)).data, r.data)

  // B has the opposite pending subset. Accept an ignored default for one
  // member without changing the same label or the same external key on A.
  const pendingB = await check(right, after.report, focus + 1)
  const ignored = await post<TagGroup>(compact, accept(right, pendingB.data, 3, focus + 1))
  privateCheck(ignored, right.a[focus + 1].id)
  assert.equal(ignored.status, 'ignored')
  assert.equal(ignored.pendingSampleIds, undefined)
  const afterB = await snapshot(pair)
  assert.deepEqual(at((await check(right, afterB.report, focus + 1)).data, 3), ignored)
  assert.deepEqual(
    afterB.report.groups.filter((g) => g.run === 'A'),
    after.report.groups.filter((g) => g.run === 'A'),
  )

  const mutation = await post<{ report: EvidenceReport; updated: number }>('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: external(focus), success: false }],
  })
  assert.equal(mutation.updated, 1)
  const latest = mutation.report
  const renewed = await check(latest, (await snapshot(latest)).report)
  assert.deepEqual(at(renewed.data, 0).pendingSampleIds, [latest.a[focus].id])
  assert.equal(at(renewed.data, 1).overrides?.[0].status, 'stale')
  await post(compact, accept(left, changed.data, 0), 409)
  const accepted = await post<TagGroup>(compact, accept(latest, renewed.data, 0))
  privateCheck(accepted, latest.a[focus].id)
  assert.deepEqual(at((await check(latest, (await snapshot(latest)).report)).data, 0), accepted)
  assert.equal(accepted.pendingSampleIds, undefined)
  assert.ok(requests <= 100)
  console.log(
    JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      requests,
      samplesPerRun: size,
      sharedLabels: labels.length,
      updatedPerRun: size / 2,
      // The report is already on screen. Count only the additional GET bodies
      // at a single snapshot, excluding headers, compression and setup calls.
      uncompressedGetBytesWithReportLoaded: {
        A: { full: one.full, reviewed: one.reviewed, sample: l.bytes },
        B: { full: two.full, reviewed: two.reviewed, sample: r.bytes },
        AB: { full: both.full, reviewed: both.reviewed, twoSampleRequests: l.bytes + r.bytes },
      },
      // No second write. Compare reserialized compact POST JSON against
      // the same revision's complete TagGroup from the subsequent GET.
      acceptResponseJsonBytes: {
        samplePost: bytes(saved),
        fullGroupFromGet: bytes(group(after.report, 'A', labels[0])),
      },
    }),
  )
})
