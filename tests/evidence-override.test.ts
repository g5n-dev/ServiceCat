import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import {
  effectiveTag,
  type ConfirmedTags,
  type LinkedRuns,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const path = '/evidence/ontology'
const nodes = '/knowledge/ontology/nodes'
const read = (client: Client, run = 'A'): Promise<TagReport> => client.call(path + '?run=' + run)
const links = async (client: Client, nodeId: string) => {
  const data: LinkedRuns = await client.call(path + '/links?nodeId=' + nodeId)
  return data.runs
}
function group(r: TagReport, label = '音箱') {
  const value = r.groups.find((g) => g.label === label)
  assert.ok(value)
  return value
}
async function setup(client: Client) {
  const create = async (type: string) => {
    const g: Ontology = await client.call(nodes, { name: '音箱', type })
    return g.nodes.find((n) => n.type === type && n.name === '音箱')!
  }
  const product = await create('product'),
    service = await create('organization')
  const rows = [
    { sampleId: 'first', ontologyTags: ['音箱', '硬件'], userText: '音箱坏了' },
    { sampleId: 'second', ontologyTags: '音箱', userText: '音箱服务中心几点下班' },
    { sampleId: 'other', ontologyTags: '硬件', userText: '电池坏了' },
  ]
  const { report }: { report: EvidenceReport } = await client.call('/evidence/import', { run: 'A', rows })
  const [first, second, other] = report.a.map((sample) => sample.id)
  return { product, service, rows, first, second, other, r: await read(client) }
}
type Edit = { action: 'confirm' | 'reset' | 'ignore'; sampleId?: string; nodeId?: string }
function input(r: TagReport, g: TagGroup, edit: Edit) {
  const { run, label, revision } = g
  const nodeRevision = edit.nodeId && r.nodes.find((n) => n.id === edit.nodeId)?.revision
  return { run, label, revision, runRevision: r.runRevision, ...edit, nodeRevision }
}
const confirm = (nodeId: string, sampleId?: string): Edit => ({ action: 'confirm', nodeId, sampleId })
const send = (c: Client, r: TagReport, g: TagGroup, edit: Edit): Promise<TagGroup> =>
  c.call(path, input(r, g, edit))

test('同批次同名标签可单独纠正一条样本的含义，不改变其他样本，撤销后重新跟随默认', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const { r, product, service, first, second } = await setup(admin)
  const g = group(r)
  assert.equal(g.status, 'ambiguous')
  assert.deepEqual(g.sampleIds, [first, second])
  const saved = await send(admin, r, g, confirm(product.id))
  assert.equal(saved.overrides, undefined)
  assert.equal((await links(admin, product.id))[0].count, 2)
  assert.deepEqual(await links(admin, service.id), [])
  const corrected = await send(operator, r, saved, confirm(service.id, second))
  assert.equal(corrected.status, 'confirmed')
  assert.equal(corrected.nodeId, product.id)
  assert.equal(corrected.by, saved.by)
  assert.equal(corrected.at, saved.at)
  assert.notEqual(corrected.revision, saved.revision)
  assert.equal(corrected.overrides?.length, 1)
  const entry = corrected.overrides?.[0]
  assert.ok(entry && entry.at > 0)
  assert.deepEqual(entry, {
    sampleId: second,
    nodeId: service.id,
    status: 'confirmed',
    by: 'operator',
    at: entry.at,
  })
  assert.deepEqual(group(await read(admin)), corrected)
  assert.equal(effectiveTag(corrected, first).nodeId, product.id)
  assert.equal(effectiveTag(corrected, second).nodeId, service.id)
  for (const node of [product, service])
    assert.deepEqual(await links(admin, node.id), [
      { run: 'A', count: 1, labels: ['音箱'], revision: r.runRevision },
    ])
  const ignored = await send(admin, r, corrected, { action: 'ignore', sampleId: second })
  assert.equal(ignored.overrides?.[0].status, 'ignored')
  assert.equal(effectiveTag(ignored, second).nodeId, undefined)
  assert.equal((await links(admin, product.id))[0].count, 1)
  assert.deepEqual(await links(admin, service.id), [])
  const reverted = await send(admin, r, ignored, { action: 'reset', sampleId: second })
  assert.equal(reverted.overrides, undefined)
  assert.equal(effectiveTag(reverted, second).nodeId, product.id)
  assert.notEqual(reverted.revision, ignored.revision)
  assert.equal((await links(admin, product.id))[0].count, 2)
  await admin.call(path, input(r, reverted, { action: 'reset', sampleId: second }), 409)
})

test('可先逐条确认再批量确认、忽略或撤销，反查合并多个标签且不跨标签屏蔽其他命中', async (t) => {
  const { admin } = await environment(t)
  const { r, product, service, first, second } = await setup(admin)
  const one = await send(admin, r, group(r), confirm(product.id, first))
  assert.equal(one.status, 'ambiguous')
  assert.ok(one.revision)
  assert.equal((await links(admin, product.id))[0].count, 1)
  const both = await send(admin, r, one, { action: 'ignore', sampleId: second })
  assert.equal(both.overrides?.length, 2)
  const batch = await send(admin, r, both, confirm(service.id))
  assert.deepEqual(batch.overrides, both.overrides)
  assert.deepEqual(await links(admin, service.id), [])
  const skip = await send(admin, r, batch, { action: 'ignore' })
  assert.equal(skip.status, 'ignored')
  assert.equal((await links(admin, product.id))[0].count, 1)
  const reset = await send(admin, r, skip, { action: 'reset' })
  assert.equal(reset.status, 'ambiguous')
  assert.deepEqual(reset.overrides, both.overrides)
  await send(admin, r, group(r, '硬件'), confirm(product.id))
  const [linked] = await links(admin, product.id)
  assert.deepEqual([...linked.labels].sort(), ['硬件', '音箱'].sort())
  assert.equal(linked.count, 2)
  const ignoredBoth = await send(admin, r, reset, { action: 'ignore', sampleId: first })
  assert.equal(ignoredBoth.overrides?.length, 2)
  assert.deepEqual(await links(admin, product.id), [
    { run: 'A', labels: ['硬件'], count: 2, revision: r.runRevision },
  ])
})

test('拒绝无标签样本、业务 ID、其他批次和租户的同名数据；例外不能绕过角色与实体限制', async (t) => {
  const { admin, browser, account, guest } = await environment(t)
  const login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'music', name: '音频', password: login.password }, 201)
  const peer = browser(false, 'music')
  await peer.call('/auth/login', login)
  const { r, product, first, other, rows } = await setup(admin)
  const foreign = await setup(peer)
  await admin.call('/evidence/import', { run: 'B', rows })
  const b = group(await read(admin, 'B'))
  const g = group(r)
  const edit = input(r, g, confirm(product.id, first))
  for (const client of [guest, await account('agent'), await account('customer')])
    await client.call(path, edit, 403)
  for (const sampleId of ['first', other, b.sampleIds[0], foreign.first]) {
    await admin.call(path, { ...edit, sampleId }, 400)
    await admin.call(path, input(r, g, { action: 'ignore', sampleId }), 400)
  }
  const foreignNode = foreign.r.nodes.find((n) => n.id === foreign.product.id)!
  await admin.call(path, { ...edit, nodeId: foreignNode.id, nodeRevision: foreignNode.revision }, 400)
  await admin.call(path, { ...edit, nodeRevision: undefined }, 400)
  await admin.call(path, input(r, g, { action: 'reset', sampleId: first }), 409)
  assert.deepEqual(group(await read(admin)), g)
  await admin.call(path, edit)
  assert.deepEqual(group(await read(admin, 'B')), b)
  assert.deepEqual(group(await read(peer)), group(foreign.r))
  assert.deepEqual(await links(peer, product.id), [])
  assert.deepEqual(await links(peer, foreign.product.id), [])
})

test('两个窗口同时改单条只成功一次，单条与批量共享修订号，另一个标签可独立编辑', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const { r, product, service, first, second } = await setup(admin)
  const g = group(r)
  const writes = await Promise.allSettled([
    send(admin, r, g, confirm(product.id, first)),
    send(operator, r, g, confirm(service.id, second)),
  ])
  const winner = writes.find((x) => x.status === 'fulfilled')
  const loser = writes.find((x) => x.status === 'rejected')
  assert.ok(winner && loser)
  assert.equal(loser.reason.actual, 409)
  const live = group(await read(admin))
  assert.deepEqual(live, winner.value)
  assert.equal(live.overrides?.length, 1)
  await admin.call(path, input(r, g, confirm(product.id)), 409)
  const defaulted = await send(admin, r, live, confirm(product.id))
  assert.notEqual(defaulted.revision, live.revision)
  await operator.call(path, input(r, live, { action: 'ignore', sampleId: first }), 409)
  await send(operator, r, group(r, '硬件'), { action: 'ignore', sampleId: first })
  assert.deepEqual(group(await read(admin)), defaulted)
})

test('重新导入仅改变默认覆盖的样本，复核默认不影响其他单条例外；重启和删除重建不串批次', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { r, product, service, first, second, rows } = await setup(admin)
  const batch = await send(admin, r, group(r), confirm(product.id))
  const special = await send(admin, r, batch, confirm(service.id, second))
  await admin.call('/evidence/import', { run: 'A', rows })
  assert.deepEqual(group(await read(admin)), special)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'first', success: true }] })
  const updated = await read(admin)
  const pending = group(updated)
  assert.notEqual(updated.runRevision, r.runRevision)
  assert.equal(pending.status, 'confirmed')
  assert.deepEqual(pending.pendingSampleIds, [first])
  assert.equal(effectiveTag(pending, first).status, 'stale')
  assert.deepEqual(pending.overrides, special.overrides)
  assert.deepEqual(await links(admin, product.id), [])
  assert.equal((await links(admin, service.id))[0].count, 1)
  await admin.call(path, input(r, pending, confirm(service.id, second)), 409)
  const current = await send(admin, updated, pending, confirm(product.id))
  assert.equal(current.status, 'confirmed')
  assert.equal(current.pendingSampleIds, undefined)
  assert.equal(effectiveTag(current, second).nodeId, service.id)
  assert.equal((await links(admin, product.id))[0].count, 1)
  assert.equal((await links(admin, service.id))[0].count, 1)
  const reviewed = await send(admin, updated, current, confirm(service.id, second))
  await reopenWorkspace()
  assert.deepEqual(group(await read(admin)), reviewed)
  assert.equal((await links(admin, service.id))[0].count, 1)
  await admin.call('/evidence/remove', { run: 'A', revision: updated.runRevision })
  for (const node of [product, service]) assert.deepEqual(await links(admin, node.id), [])
  await admin.call('/evidence/import', { run: 'A', rows })
  const fresh = await read(admin)
  assert.equal(group(fresh).overrides, undefined)
  assert.equal(group(fresh).revision, null)
  assert.ok(!group(fresh).sampleIds.includes(second))
  await admin.call(path, input(fresh, group(fresh), confirm(service.id, second)), 400)
})

test('实体更名或重建使关联它的例外单独过期，反查不回落到默认，过期默认也不会遮住有效例外', async (t) => {
  const { admin } = await environment(t)
  const { r, product, service, second } = await setup(admin)
  const batch = await send(admin, r, group(r), confirm(product.id))
  const corrected = await send(admin, r, batch, confirm(service.id, second))
  const after: Ontology = await admin.call(
    nodes + '/' + service.id,
    { name: '音箱服务部', type: service.type, revision: service.revision },
    200,
    'PUT',
  )
  const renamed = after.nodes.find((n) => n.id === service.id)!
  const groupAfterRename = group(await read(admin))
  assert.equal(groupAfterRename.status, 'confirmed')
  assert.equal(groupAfterRename.overrides?.[0].status, 'stale')
  assert.equal((await links(admin, product.id))[0].count, 1)
  assert.deepEqual(await links(admin, service.id), [])
  await admin.call(path, input(r, corrected, confirm(service.id, second)), 409)
  await admin.call(nodes + '/' + service.id, { revision: renamed.revision }, 200, 'DELETE')
  const replacement: Ontology = await admin.call(nodes, { type: service.type, name: service.name })
  const next = replacement.nodes.find((n) => n.type === service.type && n.name === service.name)!
  assert.notEqual(next.id, service.id)
  assert.deepEqual(await links(admin, next.id), [])
  const updated = await read(admin)
  assert.equal(group(updated).overrides?.[0].status, 'stale')
  await send(admin, updated, group(updated), confirm(next.id, second))
  await admin.call(nodes + '/' + product.id, { revision: product.revision }, 200, 'DELETE')
  const current = group(await read(admin))
  assert.equal(current.status, 'stale')
  assert.equal(current.overrides?.[0].status, 'confirmed')
  assert.equal((await links(admin, next.id))[0].count, 1)
})

test('规则筛选只返回两批次实际生效的样本 ID，多标签去重，复核旧例外不能让新增样本继承默认', async (t) => {
  const { admin } = await environment(t)
  await admin.call(nodes, { type: 'policy', name: '无关目录', description: '目录内部说明' })
  const { product, service, rows, r, first, second, other } = await setup(admin)
  const b: EvidenceReport = (
    await admin.call('/evidence/import', {
      run: 'B',
      rows: [...rows, { sampleId: 'extra', ontologyTags: '未复核的业务标签', success: true }],
    })
  ).report
  const bReport = await read(admin, 'B')
  const view = (): Promise<ConfirmedTags> => admin.call(path + '?run=A&other=B&view=confirmed')
  assert.deepEqual(await view(), { runRevision: r.runRevision, otherRevision: b.run.revision, nodes: [] })
  const main = await send(admin, r, group(r), confirm(product.id))
  await send(admin, r, main, confirm(service.id, second))
  await send(admin, r, group(r, '硬件'), confirm(product.id))
  await send(admin, bReport, group(bReport), confirm(product.id, b.a[1].id))
  const active = await view()
  assert.equal(active.runRevision, r.runRevision)
  assert.equal(active.otherRevision, b.run.revision)
  assert.equal(active.nodes.length, 2)
  assert.deepEqual(
    active.nodes.find((n) => n.id === product.id)?.sampleIds.sort(),
    [first, other, b.a[1].id].sort(),
  )
  assert.deepEqual(active.nodes.find((n) => n.id === service.id)?.sampleIds, [second])
  assert.doesNotMatch(JSON.stringify(active), /音箱坏了|电池坏了|服务中心几点下班|目录|未复核的业务标签/)
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 'new', ontologyTags: '音箱', success: true }],
  })
  const pending = await view()
  assert.equal(pending.nodes.length, 2)
  assert.deepEqual(
    pending.nodes.find((n) => n.id === product.id)?.sampleIds.sort(),
    [first, other, b.a[1].id].sort(),
  )
  assert.deepEqual(pending.nodes.find((n) => n.id === service.id)?.sampleIds, [second])
  const updated = await read(admin)
  const revised = await send(admin, updated, group(updated), confirm(service.id, second))
  assert.equal(revised.status, 'confirmed')
  const added = revised.sampleIds.find((id) => id !== first && id !== second)!
  assert.deepEqual(revised.pendingSampleIds, [added])
  assert.equal(effectiveTag(revised, added).status, 'stale')
  const reviewed = await view()
  assert.deepEqual(reviewed.nodes.find((n) => n.id === service.id)?.sampleIds, [second])
  assert.deepEqual(
    reviewed.nodes.find((n) => n.id === product.id)?.sampleIds.sort(),
    [first, other, b.a[1].id].sort(),
  )
  const runs = await links(admin, product.id)
  assert.equal(runs.length, 2)
  assert.deepEqual(
    runs.find((x) => x.run === 'B'),
    { run: 'B', revision: b.run.revision, labels: ['音箱'], count: 1 },
  )
  const a = runs.find((x) => x.run === 'A')!
  assert.equal(a.revision, updated.runRevision)
  assert.equal(a.count, 2)
  assert.deepEqual(a.labels.sort(), ['音箱', '硬件'].sort())
})
