import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import {
  effectiveTag,
  needsTagReview,
  tagKey,
  type ConfirmedTags,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const path = '/evidence/ontology'
const scoped = path + '?view=sample'
const nodes = '/knowledge/ontology/nodes'
const rows = [
  { sampleId: 'ext-first', ontologyTags: ['ＡＣＭＥ　维修', '甲样本独有标签'], userText: '甲样本客户原话' },
  {
    sampleId: 'ext-second',
    ontologyTags: ['上门', 'acme   维修', '上门', '乙样本独有标签'],
    reply: '乙样本回复内容',
  },
  { sampleId: 'ext-third', ontologyTags: 'Acme 维修', userText: '丙样本客户原话' },
  { sampleId: 'ext-blank', success: true },
]
async function setup(c: Client) {
  async function create(type: string) {
    const g: Ontology = await c.call(nodes, { name: 'Acme 维修', type, description: '内部实体说明' })
    return g.nodes.find((n) => n.type === type && n.name === 'Acme 维修')!
  }
  const company = await create('organization'),
    team = await create('process')
  const { report }: { report: EvidenceReport } = await c.call('/evidence/import', { run: 'A', rows })
  const [first, second, third, blank] = report.a.map((s) => s.id)
  return { first, second, third, blank, company, team, revision: report.run.revision }
}
const url = (sampleId: string, runRevision: string, run = 'A') =>
  path + '/sample?' + new URLSearchParams({ run, runRevision, sampleId })
const read = (c: Client, id: string, revision: string): Promise<TagReport> => c.call(url(id, revision))
const full = (c: Client): Promise<TagReport> => c.call(path + '?run=A')
function shared(r: TagReport) {
  const labels = r.groups.filter((g) => tagKey(g.label) === 'acme 维修')
  assert.equal(labels.length, 1)
  return labels[0]
}
function submit(
  r: TagReport,
  action: 'confirm' | 'ignore' | 'reset' | 'accept',
  sampleId?: string,
  nodeId?: string,
) {
  const { run, label, revision } = shared(r)
  return {
    run,
    label,
    revision,
    runRevision: r.runRevision,
    action,
    sampleId,
    nodeId,
    nodeRevision: nodeId && r.nodes.find((n) => n.id === nodeId)!.revision,
  }
}

test('单样本视图按本行顺序和拼写返回标签，保留同名候选，排除其他样本标识、原文和实体说明', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const { first, second, third, blank, revision, company, team } = await setup(admin)
  const report = await full(admin)
  const selected = await read(operator, second, revision)
  assert.equal(selected.runRevision, revision)
  assert.equal(selected.truncated, report.truncated)
  assert.deepEqual(selected.nodes, report.nodes)
  assert.deepEqual(
    selected.groups.map((g) => g.label),
    ['上门', 'acme 维修', '乙样本独有标签'],
  )
  for (const g of selected.groups) {
    assert.equal(g.run, 'A')
    assert.deepEqual(g.sampleIds, [second])
    assert.equal(g.revision, null)
    assert.equal(g.overrides, undefined)
    assert.equal(g.pendingSampleIds, undefined)
  }
  assert.equal(shared(selected).status, 'ambiguous')
  assert.deepEqual(shared(selected).candidates.sort(), [company.id, team.id].sort())
  assert.equal(shared(await read(admin, first, revision)).label, 'ACME 维修')
  const serialized = JSON.stringify(selected)
  assert.doesNotMatch(serialized, /甲样本|丙样本|回复内容|内部实体说明|ext-second/)
  for (const id of [first, third, blank]) assert.ok(!serialized.includes(id))
  assert.deepEqual(await read(admin, blank, revision), {
    runRevision: revision,
    truncated: report.truncated,
    nodes: report.nodes,
    groups: [],
  })
})

test('单样本读写仅管理与运营可用，拒绝缺参、多值、伪造、错批次与其他租户的样本', async (t) => {
  const { admin, browser, account, guest } = await environment(t)
  const { first, revision } = await setup(admin)
  const valid = url(first, revision)
  const original = await read(admin, first, revision)
  const edit = submit(original, 'ignore', first)
  await browser().call(valid, undefined, 401)
  for (const user of [guest, await account('agent'), await account('customer')]) {
    await user.call(valid, undefined, 403)
    await user.call(scoped, edit, 403)
  }
  for (const field of ['run', 'runRevision', 'sampleId']) {
    const params = new URLSearchParams({ run: 'A', runRevision: revision, sampleId: first })
    params.delete(field)
    await admin.call(path + '/sample?' + params, undefined, 400)
  }
  for (const invalid of [
    url('ext-first', revision),
    url(randomUUID(), revision),
    url(first, 'bad'),
    valid + '&run=A',
    valid + '&view=confirmed',
    valid + '&other=B',
  ])
    await admin.call(invalid, undefined, 400)
  const { report: b }: { report: EvidenceReport } = await admin.call('/evidence/import', { run: 'B', rows })
  await admin.call(url(first, b.run.revision, 'B'), undefined, 400)
  await admin.call(url(b.a[0].id, revision), undefined, 400)
  const login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'same-tags', name: '另一工作区', password: login.password }, 201)
  const peer = browser(false, 'same-tags')
  await peer.call('/auth/login', login)
  const theirs = await setup(peer)
  await peer.call(url(first, theirs.revision), undefined, 400)
  await admin.call(url(theirs.first, revision), undefined, 400)
  await peer.call(scoped, { ...edit, runRevision: theirs.revision }, 400)
  assert.deepEqual(await read(admin, first, revision), original)
  assert.deepEqual(await read(await account('operator'), first, revision), original)
})

test('跨行归一后的同一标签共享修订锁，局部确认、忽略和撤销仅返回本行，原批次接口保留所有例外', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { first, second, third, company, team, revision } = await setup(admin)
  const original = await read(operator, first, revision)
  const base: TagGroup = await admin.call(path, submit(original, 'confirm', undefined, company.id))
  assert.deepEqual(base.sampleIds, [first, second, third])
  const a = await read(operator, first, revision),
    b = await read(operator, second, revision)
  assert.equal(shared(b).revision, base.revision)
  const ignored: TagGroup = await operator.call(scoped, submit(a, 'ignore', first))
  assert.deepEqual(ignored.sampleIds, [first])
  assert.equal(ignored.overrides?.[0].status, 'ignored')
  await admin.call(scoped, submit(b, 'confirm', second, team.id), 409)
  const refreshed = await read(admin, second, revision)
  assert.equal(shared(refreshed).revision, ignored.revision)
  assert.equal(shared(refreshed).overrides, undefined)
  assert.equal(effectiveTag(shared(refreshed), second).nodeId, company.id)
  const corrected: TagGroup = await admin.call(scoped, submit(refreshed, 'confirm', second, team.id))
  assert.equal(corrected.label, 'acme 维修')
  assert.deepEqual(corrected.sampleIds, [second])
  assert.deepEqual(
    corrected.overrides?.map((o) => o.sampleId),
    [second],
  )
  assert.equal(effectiveTag(corrected, second).nodeId, team.id)
  assert.ok(!JSON.stringify(corrected).includes(first))
  assert.deepEqual(shared(await read(operator, second, revision)), corrected)
  const all = shared(await full(admin))
  assert.equal(all.overrides?.length, 2)
  assert.equal(effectiveTag(all, first).status, 'ignored')
  assert.equal(effectiveTag(all, third).nodeId, company.id)
  const restored: TagGroup = await operator.call(
    scoped,
    submit(await read(operator, first, revision), 'reset', first),
  )
  assert.equal(restored.overrides, undefined)
  assert.deepEqual(restored.sampleIds, [first])
  await reopenWorkspace()
  assert.deepEqual(shared(await read(operator, first, revision)), restored)
  assert.equal(effectiveTag(shared(await read(admin, second, revision)), second).nodeId, team.id)
})

test('补齐后旧版本不可读写，待审和过期例外只属于对应样本，局部沿用不会丢失其他已审样本', async (t) => {
  const { admin } = await environment(t)
  const { first, second, third, company, team, revision } = await setup(admin)
  await admin.call(path, submit(await full(admin), 'confirm', undefined, company.id))
  await admin.call(scoped, submit(await read(admin, first, revision), 'confirm', first, team.id))
  const before = await read(admin, second, revision)
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: [
      { sampleId: 'ext-first', success: false },
      { sampleId: 'ext-second', responseMs: 0 },
    ],
  })
  await admin.call(url(second, revision), undefined, 409)
  await admin.call(scoped, submit(before, 'accept', second), 409)
  const version = report.run.revision
  const a = shared(await read(admin, first, version))
  assert.deepEqual(a.pendingSampleIds, [first])
  assert.equal(effectiveTag(a, first).status, 'stale')
  assert.equal(needsTagReview(a, first), false)
  const b = await read(admin, second, version)
  assert.deepEqual(shared(b).pendingSampleIds, [second])
  assert.equal(shared(b).overrides, undefined)
  assert.equal(needsTagReview(shared(b), second), true)
  const c = shared(await read(admin, third, version))
  assert.equal(c.pendingSampleIds, undefined)
  assert.equal(c.overrides, undefined)
  assert.equal(c.status, 'confirmed')
  const accepted: TagGroup = await admin.call(scoped, submit(b, 'accept', second))
  assert.equal(accepted.pendingSampleIds, undefined)
  assert.equal(accepted.overrides, undefined)
  assert.deepEqual(accepted.sampleIds, [second])
  assert.deepEqual(shared(await read(admin, second, version)), accepted)
  const complete = shared(await full(admin))
  assert.deepEqual(complete.pendingSampleIds, [first])
  assert.equal(effectiveTag(complete, first).status, 'stale')
  const active: ConfirmedTags = await admin.call(path + '?run=A&view=confirmed')
  assert.deepEqual(active.nodes.find((n) => n.id === company.id)?.sampleIds.sort(), [second, third].sort())
  assert.ok(!active.nodes.some((n) => n.id === team.id))
  await admin.call(
    nodes + '/' + company.id,
    { name: '已调整部门', type: company.type, revision: company.revision },
    200,
    'PUT',
  )
  assert.equal(shared(await read(admin, second, version)).status, 'stale')
})

test('局部写入模式须显式指定样本，拒绝拼错的视图和不属于本行的标签，失败后锁不变', async (t) => {
  const { admin } = await environment(t)
  const { first, second, blank, revision, company } = await setup(admin)
  const report = await read(admin, first, revision)
  const edit = submit(report, 'confirm', first, company.id)
  await admin.call(scoped, submit(report, 'confirm', undefined, company.id), 400)
  await admin.call(scoped, { ...edit, sampleId: blank }, 400)
  await admin.call(scoped, { ...edit, label: '甲样本独有标签', sampleId: second }, 400)
  for (const query of ['view=confirmed', 'view=', 'view=sample&view=sample', 'view=sample&other=B'])
    await admin.call(path + '?' + query, edit, 400)
  assert.deepEqual(await read(admin, first, revision), report)
  const legacy: TagGroup = await admin.call(path, edit)
  assert.equal(legacy.sampleIds.length, 3)
  assert.equal(legacy.overrides?.[0].sampleId, first)
})
