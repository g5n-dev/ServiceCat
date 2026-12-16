import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import {
  effectiveTag,
  hydrateTagReport,
  needsTagReview,
  type ConfirmedTags,
  type LinkedRuns,
  type ReviewedTags,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const route = '/evidence/ontology'
const rows = [
  { sampleId: 's1', ontologyTags: ['保修', '设备'], userText: '设备保修材料' },
  { sampleId: 's2', ontologyTags: '设备|保修', userText: '设备保修流程' },
]
const read = (c: Client, query = 'run=A'): Promise<TagReport> => c.call(route + '?' + query)
const view = (c: Client, query = 'run=A'): Promise<ConfirmedTags> =>
  c.call(route + '?' + query + '&view=confirmed')
const report = (c: Client, query = 'run=A'): Promise<EvidenceReport> => c.call('/evidence/report?' + query)
async function linked(c: Client, id: string) {
  const { runs }: LinkedRuns = await c.call(route + '/links?nodeId=' + id)
  return runs
}
function find(r: TagReport, label = '保修', run = 'A') {
  const g = r.groups.find((g) => g.run === run && g.label === label)
  assert.ok(g)
  return g
}
function request(r: TagReport, group: TagGroup, nodeId: string, sampleId?: string) {
  const { run, label, revision } = group
  const base = { run, label, revision, runRevision: r.runRevision, sampleId }
  if (nodeId === 'ignore' || nodeId === 'reset') return { ...base, action: nodeId }
  return { ...base, action: 'confirm', nodeId, nodeRevision: r.nodes.find((n) => n.id === nodeId)!.revision }
}
const decide = (c: Client, r: TagReport, g: TagGroup, nodeId: string, sampleId?: string): Promise<TagGroup> =>
  c.call(route, request(r, g, nodeId, sampleId))
async function setup(c: Client) {
  async function create(name: string) {
    const graph: Ontology = await c.call('/knowledge/ontology/nodes', { name, type: 'concept' })
    return graph.nodes.find((n) => n.name === name && n.type === 'concept')!.id
  }
  const service = await create('保修'),
    device = await create('设备')
  const { report }: { report: EvidenceReport } = await c.call('/evidence/import', { run: 'A', rows })
  const [first, second] = report.a.map((s) => s.id)
  const r = await read(c)
  await decide(c, r, find(r), service)
  await decide(c, r, find(r, '设备'), device)
  return { first, second, service, device, initialStatus: find(r).status, r: await read(c) }
}
test('同标签追加只隔离新样本，旧关联保持生效，重新确认前不得给新样本分配旧结论', async (t) => {
  const { admin } = await environment(t)
  const { service, device, first, second, r } = await setup(admin)
  const { report: next }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 's3', ontologyTags: '保修', success: true }],
  })
  const added = next.a.find((s) => s.data.sampleId === 's3')!.id
  const changed = await read(admin)
  const current = find(changed)
  assert.deepEqual(await linked(admin, service), [
    { run: 'A', count: 2, labels: ['保修'], revision: changed.runRevision },
  ])
  assert.notEqual(changed.runRevision, r.runRevision)
  assert.equal(current.status, 'confirmed')
  assert.deepEqual(current.pendingSampleIds, [added])
  assert.equal(needsTagReview(current, added), true)
  assert.equal(needsTagReview(current, first), false)
  assert.equal(effectiveTag(current, added).status, 'stale')
  assert.ok([first, second].every((id) => effectiveTag(current, id).status === 'confirmed'))
  assert.deepEqual(find(changed, '设备'), find(r, '设备'))
  assert.equal((await linked(admin, device))[0].count, 2)
  await admin.call(route, request(r, find(r), service), 409)
  const reviewed = await decide(admin, changed, current, service)
  assert.equal(reviewed.pendingSampleIds, undefined)
  assert.equal((await linked(admin, service))[0].count, 3)
})

test('补齐一个样本的观测后仅该样本涉及的全部标签待审，未改动样本继续命中', async (t) => {
  const { admin } = await environment(t)
  const { service, device, first, second } = await setup(admin)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 's1', responseMs: 0 }] })
  const active = await view(admin)
  assert.equal(active.nodes.length, 2)
  const r = await read(admin)
  for (const [label, id] of [
    ['保修', service],
    ['设备', device],
  ]) {
    const g = find(r, label)
    assert.equal(g.status, 'confirmed')
    assert.deepEqual(g.pendingSampleIds, [first])
    assert.equal(effectiveTag(g, first).status, 'stale')
    assert.equal(effectiveTag(g, second).status, 'confirmed')
    assert.deepEqual(active.nodes.find((n) => n.id === id)?.sampleIds, [second])
    assert.equal((await linked(admin, id))[0].count, 1)
  }
})

test('预览、幂等重放和整批冲突均不改变生效范围或版本，失败项之前的补齐也不能生效', async (t) => {
  const { admin } = await environment(t)
  const { service, r } = await setup(admin)
  const data = await report(admin)
  const active = await view(admin)
  const append = [
    { sampleId: 's1', success: false },
    { sampleId: 's3', ontologyTags: '设备|保修', userText: '预览新行' },
  ]
  const preview = await admin.call('/evidence/preview', { run: 'A', rows: append })
  assert.equal(preview.added, 1)
  assert.equal(preview.updated, 1)
  assert.deepEqual(preview.errors, [])
  assert.deepEqual(await read(admin), r)
  const conflict = { run: 'A', rows: [...append, { sampleId: 's2', userText: '与已存原文冲突' }] }
  assert.ok((await admin.call('/evidence/preview', conflict)).errors.length)
  await admin.call('/evidence/import', conflict, 409)
  assert.deepEqual(await report(admin), data)
  const replay = await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 's1', ontologyTags: ' 设备｜保修 ｜保修 ' }, rows[1]],
  })
  assert.deepEqual([replay.added, replay.updated, replay.unchanged], [0, 0, 2])
  assert.deepEqual(await read(admin), r)
  assert.deepEqual(await view(admin), active)
  assert.equal((await linked(admin, service))[0].count, 2)
})

test('例外遮挡增量默认，重审默认不能激活过期例外；撤销例外按当前证据决定是否继续待审', async (t) => {
  const { admin } = await environment(t)
  const { r, first, second, service, device } = await setup(admin)
  await decide(admin, r, find(r), device, first)
  const ignored = await decide(admin, r, find(r, '设备'), 'ignore')
  await decide(admin, r, ignored, 'ignore', first)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 's1', taskSuccess: false }] })
  const updated = await read(admin)
  for (const g of updated.groups) {
    assert.deepEqual(g.pendingSampleIds, [first])
    assert.equal(effectiveTag(g, first).status, 'stale')
    assert.equal(needsTagReview(g, first), false)
    assert.equal(effectiveTag(g, second).status, g.status)
  }
  assert.equal(find(updated, '设备').status, 'ignored')
  assert.equal((await linked(admin, service))[0].count, 1)
  assert.deepEqual(await linked(admin, device), [])
  const renewed = await decide(admin, updated, find(updated), service)
  assert.equal(renewed.pendingSampleIds, undefined)
  assert.equal(effectiveTag(renewed, first).status, 'stale')
  assert.equal((await linked(admin, service))[0].count, 1)
  const restored = await decide(admin, updated, renewed, 'reset', first)
  assert.equal(effectiveTag(restored, first).status, 'confirmed')
  assert.equal((await linked(admin, service))[0].count, 2)
  const uncovered = await decide(admin, updated, find(updated, '设备'), 'reset', first)
  assert.equal(needsTagReview(uncovered, first), true)
  assert.equal(effectiveTag(uncovered, first).status, 'stale')
  const individual = await decide(admin, updated, uncovered, device, first)
  assert.deepEqual(individual.pendingSampleIds, [first])
  assert.equal(needsTagReview(individual, first), false)
  assert.equal(effectiveTag(individual, first).status, 'confirmed')
  assert.equal((await linked(admin, device))[0].count, 1)
  const rechecked = await decide(admin, updated, individual, 'ignore')
  assert.equal(rechecked.pendingSampleIds, undefined)
  assert.equal(effectiveTag(rechecked, first).status, 'confirmed')
  assert.equal(effectiveTag(rechecked, second).status, 'ignored')
})

test('同组多个例外只失效证据改变的一条，撤销默认后仍按各自的证据范围执行', async (t) => {
  const { admin } = await environment(t)
  const { r, first, second, service, initialStatus } = await setup(admin)
  const one = await decide(admin, r, find(r), service, first)
  await decide(admin, r, one, service, second)
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 's2', expectedReply: '准备发票与序列号' }],
  })
  const changed = await read(admin)
  const g = find(changed)
  assert.deepEqual(g.pendingSampleIds, [second])
  assert.equal(effectiveTag(g, first).status, 'confirmed')
  assert.equal(effectiveTag(g, second).status, 'stale')
  assert.deepEqual((await view(admin)).nodes.find((n) => n.id === service)?.sampleIds, [first])
  const cleared = await decide(admin, changed, g, 'reset')
  assert.equal(cleared.status, initialStatus)
  assert.equal(cleared.pendingSampleIds, undefined)
  assert.deepEqual(cleared.overrides, g.overrides)
  assert.equal((await linked(admin, service))[0].count, 1)
  const reviewed = await decide(admin, changed, cleared, service, second)
  assert.equal(reviewed.pendingSampleIds, undefined)
  assert.equal((await linked(admin, service))[0].count, 2)
})

test('只补标签也使该样本的旧结论待审，两批次同名标识互不影响，复核视图和筛选视图与反查一致', async (t) => {
  const { admin } = await environment(t)
  const { service, device, first, second } = await setup(admin)
  const { report: b }: { report: EvidenceReport } = await admin.call('/evidence/import', { run: 'B', rows })
  const bTags = await read(admin, 'run=B')
  const bSaved = await decide(admin, bTags, find(bTags, '保修', 'B'), service)
  const query = 'run=A&other=B'
  const oldReport = await report(admin, query)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 's1', ontologyTags: ['扩展标签'] }] })
  const all = await read(admin, query)
  assert.deepEqual(find(all, '保修', 'B'), bSaved)
  for (const label of ['设备', '保修']) assert.deepEqual(find(all, label).pendingSampleIds, [first])
  const extra = find(all, '扩展标签')
  assert.equal(extra.revision, null)
  assert.equal(extra.pendingSampleIds, undefined)
  assert.equal(needsTagReview(extra, first), false)
  const compact: ReviewedTags = await admin.call(route + '?' + query + '&view=reviewed')
  assert.doesNotMatch(JSON.stringify(compact), /扩展标签|设备保修材料|设备保修流程/)
  assert.deepEqual(hydrateTagReport(compact, oldReport).groups, [])
  assert.deepEqual(hydrateTagReport(compact, await report(admin, query)), all)
  const active = await view(admin, query)
  assert.equal(active.runRevision, all.runRevision)
  assert.equal(active.otherRevision, b.run.revision)
  assert.deepEqual(
    active.nodes.find((n) => n.id === service)?.sampleIds.sort(),
    [second, ...b.a.map((s) => s.id)].sort(),
  )
  assert.deepEqual(active.nodes.find((n) => n.id === device)?.sampleIds, [second])
  assert.doesNotMatch(JSON.stringify(active), /扩展标签|设备保修材料|设备保修流程/)
  const matches = await linked(admin, service)
  assert.equal(matches.length, 2)
  assert.equal(matches.find((x) => x.run === 'A')?.count, 1)
  assert.equal(matches.find((x) => x.run === 'B')?.count, 2)
})

test('SDK 探针和日志只改变对应样本，跨来源重放不重复失效；旧版本和无权角色不能直接恢复', async (t) => {
  const { admin, account, guest } = await environment(t)
  const operator = await account('operator')
  const { first, second, service, r } = await setup(operator)
  const { url: baseUrl } = await admin.call('/evidence')
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/api\/evidence$/)
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  const client = createEvidenceClient({ baseUrl, run: 'A', token })
  const probe = { sampleId: 's1', asrLatencyMs: 0 }
  assert.equal((await client.probe(probe)).updated, 1)
  const afterProbe = await read(operator)
  assert.deepEqual(find(afterProbe).pendingSampleIds, [first])
  assert.equal((await client.probe(probe)).unchanged, 1)
  assert.deepEqual(await read(operator), afterProbe)
  await operator.call(route, request(r, find(r), service), 409)
  const edit = request(afterProbe, find(afterProbe), service)
  for (const client of [guest, await account('agent'), await account('customer')]) {
    await client.call(route, edit, 403)
    await client.call(route + '?run=A&view=reviewed', undefined, 403)
    await client.call(route + '?run=A&view=confirmed', undefined, 403)
  }
  await operator.call(route, edit)
  const logs = [JSON.stringify({ sampleId: 's2', responseMs: 220 })]
  assert.equal((await client.sidecar(logs)).updated, 1)
  const afterLogs = await read(operator)
  assert.deepEqual(find(afterLogs).pendingSampleIds, [second])
  assert.deepEqual(find(afterLogs, '设备').pendingSampleIds?.slice().sort(), [first, second].sort())
  assert.equal((await client.batch([probe])).unchanged, 1)
  assert.deepEqual(await read(operator), afterLogs)
  const { a } = await report(operator)
  assert.ok(a[0].sources.includes('probe') && a[1].sources.includes('sidecar'))
  assert.deepEqual((await view(operator)).nodes.find((n) => n.id === service)?.sampleIds, [first])
})

test('重启保留待审范围及逐条重审结果，删除重建不继承旧证据或例外', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { first, second, service, device } = await setup(admin)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 's1', success: true }] })
  const pending = await read(admin)
  const scoped = await decide(admin, pending, find(pending), device, first)
  assert.equal(needsTagReview(scoped, first), false)
  const changed = await read(admin)
  assert.deepEqual(find(changed).pendingSampleIds, [first])
  await reopenWorkspace()
  assert.deepEqual(await read(admin), changed)
  assert.deepEqual((await view(admin)).nodes.find((n) => n.id === service)?.sampleIds, [second])
  await admin.call('/evidence/remove', { run: 'A', revision: changed.runRevision })
  await admin.call('/evidence/import', { run: 'A', rows })
  const recreated = await read(admin)
  assert.notEqual(recreated.runRevision, changed.runRevision)
  for (const g of recreated.groups) {
    assert.equal(g.revision, null)
    assert.equal(g.overrides, undefined)
    assert.equal(g.pendingSampleIds, undefined)
  }
  assert.deepEqual((await view(admin)).nodes, [])
  assert.deepEqual(await linked(admin, service), [])
  assert.deepEqual(await linked(admin, device), [])
  await admin.call(route, request(changed, scoped, service), 409)
  await admin.call(route, request(recreated, find(recreated), device, first), 400)
})
