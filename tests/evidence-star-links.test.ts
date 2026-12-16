import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { test } from 'node:test'
import { effectiveTag, type LinkedRuns, type TagGroup, type TagReport } from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const route = '/evidence/ontology'
const links = (c: Client, id: string): Promise<LinkedRuns> => c.call(route + '/links?nodeId=' + id)
const report = (c: Client, run: string): Promise<TagReport> => c.call(route + '?run=' + run)
async function upload(c: Client, run: string, ontologyTags: string) {
  await c.call('/evidence/import', { run, rows: [{ sampleId: 'same', ontologyTags }] })
  return report(c, run)
}

async function confirm(
  c: Client,
  data: TagReport,
  id: string,
  label = data.groups[0].label,
  sampleId?: string,
) {
  const group = data.groups.find((g) => g.label === label)!
  await c.call(route, {
    run: group.run,
    runRevision: data.runRevision,
    revision: group.revision,
    label,
    action: 'confirm',
    nodeId: id,
    nodeRevision: data.nodes.find((n) => n.id === id)!.revision,
    sampleId,
  })
}

test('星图反查取完候选后另一连接删除批次，当前请求按原快照返回，下一次读取才移除结果', async (t) => {
  const { admin, dir } = await environment(t)
  const a = await upload(admin, 'A', '返修')
  const id = a.nodes[0].id
  await confirm(admin, a, id)
  const before = { runs: [{ run: 'A', revision: a.runRevision, labels: ['返修'], count: 1 }] }
  assert.deepEqual(await links(admin, id), before)

  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  const original = StatementSync.prototype.all
  let writes = 0
  t.mock.method(StatementSync.prototype, 'all', function (this: StatementSync, ...args: unknown[]) {
    const result = Reflect.apply(original, this, args)
    if (!writes && args[0] === id && /FROM evidence_ontology WHERE node/i.test(this.sourceSQL)) {
      writes = Number(peer.prepare("DELETE FROM evidence WHERE name='A'").run().changes)
    }
    return result
  })
  const during = await links(admin, id)
  assert.equal(writes, 1)
  assert.deepEqual(during, before)
  assert.deepEqual(await links(admin, id), { runs: [] })
})

test('两个批次只通过单样本例外关联，同一事务撤销两项时反查不应混出单个旧命中', async (t) => {
  const { admin, dir } = await environment(t)
  const a = await upload(admin, 'A', '返修')
  const b = await upload(admin, 'B', '寄修')
  const id = a.nodes[0].id
  for (const data of [a, b]) {
    const group = data.groups[0]
    await confirm(admin, data, id, group.label, group.sampleIds[0])
  }
  const before = await links(admin, id)
  assert.deepEqual(before.runs.map((r) => r.run).sort(), ['A', 'B'])

  // Commit after the first run has been fully read, before resolving the second.
  // With a shared snapshot only the old pair and the new empty set are possible.
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  const original = StatementSync.prototype.all
  let writes = 0
  t.mock.method(StatementSync.prototype, 'all', function (this: StatementSync, ...args: unknown[]) {
    const rows = Reflect.apply(original, this, args)
    if (
      !writes &&
      args[0] === before.runs[0].run &&
      /FROM evidence_ontology_sample WHERE run=/i.test(this.sourceSQL)
    ) {
      writes = Number(peer.prepare('DELETE FROM evidence_ontology_sample WHERE node=?').run(id).changes)
    }
    return rows
  })
  const during = await links(admin, id)
  assert.equal(writes, 2)
  assert.deepEqual(during, before)
  assert.deepEqual(await links(admin, id), { runs: [] })
})

test('两租户引用同一平台文档 ID 和同名批次，仅反查各自有效标签，下架并同名重发不继承旧决定', async (t) => {
  const { admin, browser, reopenWorkspace } = await environment(t)
  const slug = 'star-peer'
  const password = credential()
  await admin.call('/tenants', { slug, name: '独立工作区', password }, 201)
  const peer = browser(false, slug)
  await peer.call('/auth/login', { name: 'admin', password })
  const document = '/knowledge/platform/documents/service'
  const publish = () =>
    admin.call(document, { title: '售后说明', content: '服务范围', publish: true }, 200, 'PUT')
  const articleId = (r: TagReport) =>
    r.nodes.find((n) => n.type === 'document' && n.source === 'platform' && n.name === '售后说明')!.id
  await publish()
  const own = await upload(admin, 'A', '甲方标签')
  const other = await upload(peer, 'A', '乙方标签')
  const id = articleId(own)
  assert.equal(articleId(other), id)
  await confirm(admin, own, id)
  const hits = (r: TagReport) => ({
    runs: [{ run: 'A', count: 1, labels: [r.groups[0].label], revision: r.runRevision }],
  })
  assert.deepEqual(await links(admin, id), hits(own))
  assert.deepEqual(await links(peer, id), { runs: [] })
  await confirm(peer, other, id, other.groups[0].label, other.groups[0].sampleIds[0])
  assert.deepEqual(await links(peer, id), hits(other))
  assert.deepEqual(await links(admin, id), hits(own))
  await admin.call(document + '/withdraw', {})
  for (const c of [admin, peer]) assert.deepEqual(await links(c, id), { runs: [] })
  await publish()
  const fresh = await report(peer, 'A')
  const next = articleId(fresh)
  assert.notEqual(next, id)
  assert.equal(fresh.groups[0].overrides?.[0].status, 'stale')
  for (const c of [admin, peer]) {
    assert.deepEqual(await links(c, id), { runs: [] })
    assert.deepEqual(await links(c, next), { runs: [] })
  }
  await confirm(peer, fresh, next, fresh.groups[0].label, fresh.groups[0].sampleIds[0])
  await reopenWorkspace()
  assert.deepEqual(await links(admin, next), { runs: [] })
  assert.deepEqual(await links(peer, next), hits(other))
  assert.deepEqual(await links(peer, id), { runs: [] })
})

const groupView = route + '?view=group'
const sampleView = route + '?view=sample'
function anchor(r: TagReport, label: string, sampleId: string) {
  const group = r.groups.find((g) => g.label === label)!
  return { run: group.run, runRevision: r.runRevision, revision: group.revision, label, sampleId }
}

test('星图按实体复核限定到本侧样本，撤销最后一个别名后不能凭同名实体、同组其他行或对侧映射提交', async (t) => {
  const { admin, account, browser, guest } = await environment(t)
  const operator = await account('operator')
  const name = '售后中心'
  for (const type of ['product', 'organization'])
    await admin.call('/knowledge/ontology/nodes', { name, type })
  const row = { sampleId: 'same', ontologyTags: 'tag|售后中心|门店|别名' }
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 'sibling', ontologyTags: 'TAG|门店|别名' }, row],
  })
  const a = await report(admin, 'A')
  const b = await upload(admin, 'B', row.ontologyTags)
  const id = a.nodes.find((n) => n.name === name && n.type === 'product')!.id
  const other = a.nodes.find((n) => n.name === name && n.type === 'organization')!.id
  const [sibling, selected] = a.groups[0].sampleIds
  await confirm(admin, b, id, '售后中心')
  await confirm(admin, a, other, '售后中心')
  const edit = { ...anchor(a, 'TAG', selected), action: 'ignore', queueEntityId: id }
  await operator.call(groupView, edit, 409)
  await operator.call(
    groupView,
    {
      ...edit,
      action: 'confirm',
      nodeId: id,
      nodeRevision: a.nodes.find((n) => n.id === id)!.revision,
    },
    409,
  )
  await operator.call(groupView, { ...edit, sampleId: b.groups[0].sampleIds[0] }, 400)
  for (const invalid of [
    { sampleId: undefined },
    { queueEntityId: undefined },
    { sampleId: undefined, queueEntityId: undefined },
    { queueEntityId: 'A'.repeat(32) },
    { queueEntityId: 'b'.repeat(31) },
  ])
    await operator.call(groupView, { ...edit, ...invalid }, 400)
  await operator.call(groupView + '&view=sample', edit, 400)
  await operator.call(route, edit, 400)
  assert.deepEqual((await report(admin, 'A')).groups[0], a.groups[0])

  await confirm(admin, a, id, '门店')
  await confirm(admin, a, id, '别名')
  // A valid filter and a known sample id do not confer reviewer access.
  const current = await report(admin, 'A')
  const anonymous = browser()
  for (const client of [anonymous, guest, await account('customer'), await account('agent')]) {
    const status = client === anonymous ? 401 : 403
    await client.call(route + '/links?nodeId=' + id, undefined, status)
    await client.call(groupView, edit, status)
  }
  assert.deepEqual((await report(admin, 'A')).groups, current.groups)

  // Legacy unfiltered writes return the entire group. The scoped response
  // stays limited to one row even when it uses the same filter anchor.
  const first: TagGroup = await admin.call(route, { ...anchor(a, 'TAG', sibling), action: 'ignore' })
  assert.deepEqual(first.sampleIds, [sibling, selected])
  const hide = async (label: string) => {
    const one: TagGroup = await admin.call(sampleView, {
      ...anchor(await report(admin, 'A'), label, selected),
      action: 'ignore',
      queueEntityId: id,
    })
    assert.deepEqual(one.sampleIds, [selected])
  }
  await hide('门店')
  // The filtered response still contains both overrides and the first
  // spelling. The target entity may differ from the filter entity.
  const saved: TagGroup = await operator.call(groupView, {
    ...edit,
    label: 'tag',
    revision: first.revision,
    action: 'confirm',
    nodeId: other,
    nodeRevision: a.nodes.find((n) => n.id === other)!.revision,
  })
  assert.deepEqual(saved, (await report(admin, 'A')).groups[0])
  assert.equal(saved.label, 'TAG')
  assert.equal(saved.overrides?.length, 2)
  assert.equal(effectiveTag(saved, selected).nodeId, other)
  assert.equal(effectiveTag(saved, sibling).status, 'ignored')
  const reset: TagGroup = await operator.call(groupView, {
    ...edit,
    revision: saved.revision,
    action: 'reset',
  })
  assert.deepEqual(reset, (await report(admin, 'A')).groups[0])
  assert.deepEqual(reset.overrides, first.overrides)
  const outstanding = { ...edit, revision: reset.revision }
  await hide('别名')
  const before = await report(admin, 'A')
  assert.equal(before.groups[0].revision, outstanding.revision)
  const trace =
    route +
    '/trace?' +
    new URLSearchParams({
      run: 'A',
      runRevision: a.runRevision,
      sampleId: selected,
      label: edit.label,
      revision: reset.revision!,
    })
  const history = await admin.call(trace)
  await operator.call(groupView, outstanding, 409)
  assert.deepEqual(await report(admin, 'A'), before)
  assert.deepEqual(await admin.call(trace), history)
  const legacy: TagGroup = await operator.call(sampleView, { ...outstanding, queueEntityId: undefined })
  assert.deepEqual(legacy.sampleIds, [selected])
  assert.equal(effectiveTag(legacy, selected).status, 'ignored')
})

test('星图只沿用一条增量，完整组保留其他待审和既有例外，过期筛选实体不再放行', async (t) => {
  const { admin } = await environment(t)
  const source = '/knowledge/ontology/nodes'
  const { nodes }: Ontology = await admin.call(source, { name: '服务入口', type: 'concept' })
  const gate = nodes.find((n) => n.name === '服务入口')!
  const initial = await upload(admin, 'A', '补录|入口')
  const original = initial.groups[0].sampleIds[0]
  await confirm(admin, initial, initial.nodes.find((n) => n.id !== gate.id)!.id, '补录')
  await admin.call(route, { ...anchor(await report(admin, 'A'), '补录', original), action: 'ignore' })
  await admin.call('/evidence/import', {
    run: 'A',
    rows: ['second', 'third'].map((sampleId) => ({ sampleId, ontologyTags: '补录|入口' })),
  })
  const data = await report(admin, 'A')
  const [, second, third] = data.groups[0].sampleIds
  assert.deepEqual(data.groups[0].pendingSampleIds, [second, third])
  await confirm(admin, data, gate.id, '入口')
  const body = { ...anchor(data, '补录', second), action: 'accept', queueEntityId: gate.id }
  const current: TagGroup = await admin.call(groupView, body)
  assert.deepEqual(current, (await report(admin, 'A')).groups[0])
  assert.deepEqual(current.pendingSampleIds, [third])
  assert.equal(effectiveTag(current, original).status, 'ignored')
  assert.equal(effectiveTag(current, second).status, 'confirmed')
  assert.equal(effectiveTag(current, third).status, 'stale')
  await admin.call(groupView, { ...body, sampleId: third }, 409)
  await admin.call(source + '/' + gate.id, { revision: gate.revision }, 200, 'DELETE')
  await admin.call(groupView, { ...body, sampleId: third, revision: current.revision }, 409)
  assert.deepEqual((await report(admin, 'A')).groups[0], current)
})
