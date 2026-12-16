import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import { unpackQueue, type CompactQueue } from '../evidenceCompact.ts'
import type { TagGroup, TagReport } from '../evidenceOntology.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const path = '/evidence/ontology'
const query = path + '?run=A&view=confirmed'
const compact = query + '&queue=1&layout=compact'
const tags = (c: Client): Promise<TagReport> => c.call(path + '?run=A')
const read = (c: Client): Promise<CompactQueue> => c.call(compact)
const upload = async (c: Client, rows: object[]): Promise<EvidenceReport> =>
  (await c.call('/evidence/import', { run: 'A', rows })).report
const confirmed = { unreviewed: 0, stale: 0, confirmed: 1, ignored: 0 }
const ignored = { unreviewed: 0, stale: 0, confirmed: 0, ignored: 1 }
const stale = { unreviewed: 0, stale: 1, confirmed: 0, ignored: 0 }
const pending = { unreviewed: 1, stale: 0, confirmed: 0, ignored: 0 }
function confirm(node: OntologyNode) {
  return { action: 'confirm', nodeId: node.id, nodeRevision: node.revision }
}
function lock(r: TagReport, label: string) {
  const { run, revision } = r.groups.find((g) => g.label === label)!
  return { run, runRevision: r.runRevision, label, revision }
}

// Keep the same client report (and its memoized tag counts) while reading
// consecutive HTTP responses, including the very first read after each write.
async function refresh(c: Client, data: EvidenceReport) {
  const first = await read(c)
  const current = unpackQueue(first, data)
  assert.deepEqual(await read(c), first)
  return current
}

test('同一批次修订的确认索引在并发覆盖后立即反映胜出的决定，撤销和新增另一组决定也立即生效', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const data = await upload(admin, [
    { sampleId: 'one', ontologyTags: '保修|送修' },
    { sampleId: 'two', ontologyTags: '保修' },
  ])
  const [first, second] = data.a.map((s) => s.id)
  const before = await refresh(admin, data)
  assert.deepEqual(before.queue, { [first]: { ...pending, unreviewed: 2 }, [second]: pending })
  const r = await tags(admin)
  const [product, service] = r.nodes.filter((n) => n.type === 'intent')
  const group: TagGroup = await admin.call(path, { ...lock(r, '保修'), ...confirm(product) })
  const baseline = await refresh(operator, data)
  assert.deepEqual(baseline.nodes[0].sampleIds, [first, second])

  const row = path + '?view=sample'
  const cursor = { ...lock(r, '保修'), sampleId: first, revision: group.revision }
  const writes = await Promise.allSettled([
    admin.call(row, { ...cursor, ...confirm(service) }),
    operator.call(row, { ...cursor, action: 'ignore' }),
  ])
  const winner = writes.find((w) => w.status === 'fulfilled')
  const loser = writes.find((w) => w.status === 'rejected')
  assert.ok(winner && loser)
  assert.equal(loser.reason.actual, 409)
  const updated: TagGroup = winner.value
  const rebound = writes[0].status === 'fulfilled'
  const now = await refresh(admin, data)
  assert.deepEqual(now.queue, {
    [first]: { ...(rebound ? confirmed : ignored), unreviewed: 1 },
    [second]: confirmed,
  })
  assert.deepEqual(now.nodes.find((n) => n.id === product.id)?.sampleIds, [second])
  assert.deepEqual(now.nodes.find((n) => n.id === service.id)?.sampleIds, rebound ? [first] : undefined)
  assert.deepEqual((await operator.call(query)).nodes, now.nodes)
  await operator.call(row, { ...cursor, revision: updated.revision, action: 'reset' })
  assert.deepEqual(await refresh(admin, data), baseline)
  // A cache of just the label groups with decisions at first read would
  // silently omit this newly reviewed label from the same immutable batch.
  await operator.call(row, { ...lock(r, '送修'), sampleId: first, ...confirm(service) })
  const expanded = await refresh(admin, data)
  assert.deepEqual(expanded.queue?.[first], { ...confirmed, confirmed: 2 })
  assert.deepEqual(expanded.nodes.find((n) => n.id === service.id)?.sampleIds, [first])
  assert.deepEqual(await admin.call(query + '&queue=1'), expanded)
})

test('第二个 SQLite 连接同修订等长修复标签，只读事务不见未提交状态；移除及同名重建后不沿用旧成员', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const rows = ['one', 'two'].map((sampleId) => ({ sampleId, ontologyTags: '发票' }))
  const data = await upload(admin, rows)
  const [first, second] = data.a.map((s) => s.id)
  const r = await tags(admin)
  const request = { ...lock(r, '发票'), ...confirm(r.nodes[0]) }
  await admin.call(path, request)
  const baseline = await refresh(admin, data)
  assert.deepEqual(baseline.nodes[0].sampleIds, [first, second])

  // Simulate an out-of-process repair in the disposable workspace. Neither
  // the stored revision nor any review row changes; the new label is unreviewed.
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    const change = db.prepare(
      "UPDATE evidence SET doc=json_set(doc,'$.samples[0].data.ontologyTags','报销') WHERE name='A'",
    )
    db.exec('BEGIN IMMEDIATE')
    assert.equal(change.run().changes, 1)
    assert.deepEqual(await refresh(admin, data), baseline)
    db.exec('ROLLBACK')
    assert.deepEqual(await refresh(admin, data), baseline)
    assert.equal(change.run().changes, 1)
  } finally {
    db.close()
  }
  const fixed = await refresh(admin, data)
  assert.deepEqual(fixed.nodes[0].sampleIds, [second])
  assert.deepEqual(fixed.queue, { [first]: pending, [second]: confirmed })
  const report: EvidenceReport = await admin.call('/evidence/report?run=A')
  assert.equal(report.run.revision, data.run.revision)
  assert.equal(report.a[0].data.ontologyTags, '报销')
  assert.deepEqual((await tags(admin)).groups.find((g) => g.label === '发票')?.sampleIds, [second])
  await admin.call('/evidence/remove', { run: 'A', revision: data.run.revision })
  await admin.call(compact, undefined, 400)
  const replacement = await upload(admin, rows)
  assert.notEqual(replacement.run.id, data.run.id)
  const next = await refresh(admin, replacement)
  assert.deepEqual(next.nodes, [])
  assert.deepEqual(next.queue, Object.fromEntries(replacement.a.map((s) => [s.id, pending])))
  await admin.call(path, request, 409)
  await reopenWorkspace()
  assert.deepEqual(await refresh(admin, replacement), next)
})

test('读完 A 后另一连接原子更新 A/B，本次对比仍为完整旧快照，下次才读到完整新快照', async (t) => {
  const { admin, dir } = await environment(t)
  const rows = [{ sampleId: 'shared', ontologyTags: '原始' }]
  await upload(admin, rows)
  await admin.call('/evidence/import', { run: 'B', rows })
  const pair = path + '?run=A&other=B'
  const before: TagReport = await admin.call(pair)
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  // Pause exactly between the two reads instead of racing a timed writer.
  const original = StatementSync.prototype.get
  let writes = 0
  t.mock.method(StatementSync.prototype, 'get', function (this: StatementSync, ...args: unknown[]) {
    const row = Reflect.apply(original, this, args)
    if (!writes && args[0] === 'A' && /FROM evidence WHERE name/i.test(this.sourceSQL)) {
      writes = Number(
        peer
          .prepare(
            "UPDATE evidence SET doc=json_set(doc,'$.samples[0].data.ontologyTags','变更') WHERE name IN ('A','B')",
          )
          .run().changes,
      )
    }
    return row
  })
  const during: TagReport = await admin.call(pair)
  assert.equal(writes, 2)
  assert.deepEqual(during, before)
  const after: TagReport = await admin.call(pair)
  assert.deepEqual(
    after.groups.map((g) => [g.run, g.label]),
    [
      ['A', '变更'],
      ['B', '变更'],
    ],
  )
})

test('同进程两个工作区持有相同批次快照时各自解析最新目录与处置，平台实体来源变化不污染另一租户', async (t) => {
  const { admin, dir, browser, reopenWorkspace } = await environment(t)
  const slug = 'refresh-peer'
  const password = credential()
  await admin.call('/tenants', { slug, name: '隔离副本', password }, 201)
  const peer = browser(false, slug)
  await peer.call('/auth/login', { name: 'admin', password })
  const article = { title: '退换说明', content: '售后范围', keywords: ['共享退换词'] }
  await admin.call('/knowledge/platform/documents/returns', { ...article, publish: true }, 200, 'PUT')
  const data = await upload(admin, [{ sampleId: 'shared', ontologyTags: '退换' }])
  const id = data.a[0].id
  // Copy only the batch document, not any decisions. This makes every
  // identity (including internal UUIDs and revision) equal across tenants.
  const source = new DatabaseSync(join(dir, 'evidence.sqlite'), { readOnly: true })
  const target = new DatabaseSync(join(dir, 'tenants', slug, 'evidence.sqlite'))
  try {
    const doc = source.prepare("SELECT doc FROM evidence WHERE name='A'").get()!.doc
    target.prepare("INSERT INTO evidence(name,doc) VALUES('A',?)").run(doc)
  } finally {
    source.close()
    target.close()
  }
  const r = await tags(admin)
  const keyword = r.nodes.find((n) => n.type === 'keyword' && n.name === article.keywords[0])!
  assert.equal(keyword.source, 'platform')
  const request = { ...lock(r, '退换'), ...confirm(keyword) }
  await admin.call(path, request)
  const original = await refresh(admin, data)
  assert.deepEqual(original.queue, { [id]: confirmed })
  assert.deepEqual((await refresh(peer, data)).queue, { [id]: pending })
  await peer.call(path, request)
  assert.deepEqual(await refresh(peer, data), original)

  // Adding a tenant article changes only the effective source (and the
  // fingerprint) of this keyword, without changing its name or node ID.
  await peer.call('/knowledge/tenant/documents/local', article, 200, 'PUT')
  const expired = await refresh(peer, data)
  assert.deepEqual(expired.nodes, [])
  assert.deepEqual(expired.queue, { [id]: stale })
  assert.deepEqual(await refresh(admin, data), original)
  const own = await tags(peer)
  const shared = own.nodes.find((n) => n.id === keyword.id)!
  assert.equal(shared.source, 'shared')
  await peer.call(path, { ...lock(own, '退换'), ...confirm(shared) })
  const current = await refresh(peer, data)
  assert.equal(current.nodes[0].source, 'shared')
  await reopenWorkspace()
  const refreshed = await Promise.all([refresh(admin, data), refresh(peer, data)])
  assert.deepEqual(refreshed, [original, current])
  await admin.call('/knowledge/platform/documents/returns/withdraw', {})
  assert.deepEqual(await refresh(admin, data), expired)
  assert.deepEqual(await refresh(peer, data), expired)
})

test('按实体排队的单样本提交须重验本行仍有有效关联，不借用对侧同号样本、同组其他行或过期映射', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const source = '/knowledge/ontology/nodes'
  const name = '维修机构'
  const created: Ontology = await admin.call(source, { type: 'organization', name })
  const raw = created.nodes.find((n) => n.name === name)!
  const shared = { sampleId: 'external', ontologyTags: '维修|送修|待核' }
  const data = await upload(admin, [shared, { sampleId: 'sibling', ontologyTags: '维修|送修' }])
  const [first, second] = data.a.map((s) => s.id)
  await admin.call('/evidence/import', { run: 'B', rows: [shared] })
  const r = await tags(admin)
  const entity = r.nodes.find((n) => n.id === raw.id)!
  const peer: TagReport = await admin.call(path + '?run=B')
  await admin.call(path, { ...lock(peer, '维修'), ...confirm(entity) })
  const row = path + '?view=sample'
  const target = { ...lock(r, '待核'), action: 'ignore', sampleId: first, queueEntityId: entity.id }
  const trace = (revision: string | null) =>
    admin.call(
      path +
        '/trace?' +
        new URLSearchParams({
          run: 'A',
          runRevision: r.runRevision,
          sampleId: first,
          label: target.label,
          revision: revision ?? 'none',
        }),
    )
  async function reject(revision: string | null) {
    const before = await tags(admin)
    const history = await trace(revision)
    await operator.call(row, { ...target, revision }, 409)
    assert.deepEqual(await tags(admin), before)
    assert.deepEqual(await trace(revision), history)
  }
  // A matching external ID in B cannot supply the prerequisite for A.
  await reject(null)
  // The proposed decision cannot create its own prerequisite.
  await operator.call(row, { ...target, ...confirm(entity) }, 409)
  const one: TagGroup = await admin.call(path, { ...lock(r, '维修'), ...confirm(entity) })
  const two: TagGroup = await admin.call(path, { ...lock(r, '送修'), ...confirm(entity) })
  for (const queueEntityId of ['', 'A'.repeat(32), 'a'.repeat(31), null, 123])
    await operator.call(row, { ...target, queueEntityId }, 400)
  await operator.call(path, target, 400)
  await operator.call(path, { ...target, sampleId: undefined }, 400)
  await operator.call(row, { ...target, sampleId: undefined }, 400)
  const unrelated = r.nodes.find((n) => n.type === 'intent')!
  await operator.call(row, { ...target, queueEntityId: unrelated.id }, 409)
  assert.deepEqual((await refresh(operator, data)).queue?.[first], { ...pending, confirmed: 2 })
  const hide = (g: TagGroup) =>
    admin.call(row, { ...lock(r, g.label), revision: g.revision, action: 'ignore', sampleId: first })
  await hide(one)
  // One live alias remains, so the original in-flight edit is still valid.
  const saved: TagGroup = await operator.call(row, target)
  assert.equal(saved.overrides?.[0].status, 'ignored')
  assert.deepEqual(saved.sampleIds, [first])
  await operator.call(row, { ...target, action: 'reset', revision: saved.revision })
  const revision = lock(await tags(admin), target.label).revision
  assert.ok(revision)
  const last: TagGroup = await hide(two)
  // The target group lock is current, but the other active alias disappeared.
  await reject(revision)
  assert.deepEqual((await refresh(operator, data)).nodes[0].sampleIds, [second])
  await admin.call(row, { ...lock(r, two.label), revision: last.revision, action: 'reset', sampleId: first })
  assert.deepEqual((await refresh(operator, data)).nodes[0].sampleIds.toSorted(), [first, second].toSorted())
  await admin.call(
    source + '/' + entity.id,
    { type: raw.type, name, description: '已变更', revision: raw.revision },
    200,
    'PUT',
  )
  await reject(revision)
  assert.deepEqual((await refresh(operator, data)).queue?.[first], { ...pending, stale: 1, ignored: 1 })
  // Ordinary single-sample review does not impose an unrequested entity filter.
  await operator.call(row, { ...target, revision, queueEntityId: undefined })
})
