import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { ConfirmedTags, TagReport } from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const path = '/evidence/ontology'
const nodes = '/knowledge/ontology/nodes'
const single = path + '?run=A&view=confirmed'
const both = single + '&other=B'
const queue = (c: Client, base = single): Promise<ConfirmedTags> => c.call(base + '&queue=1')
const counts = (unreviewed = 0, stale = 0, confirmed = 0, ignored = 0) => ({
  unreviewed,
  stale,
  confirmed,
  ignored,
})
async function upload(c: Client, run: string, rows: object[]) {
  const { report }: { report: EvidenceReport } = await c.call('/evidence/import', { run, rows })
  return report
}
async function create(c: Client, name: string, type = 'concept') {
  const graph: Ontology = await c.call(nodes, { name, type, description: '未公开实体说明' })
  return graph.nodes.find((n) => n.name === name && n.type === type)!
}
async function decide(
  c: Client,
  run: string,
  label: string,
  action: 'confirm' | 'ignore' | 'accept' | 'reset',
  sampleId?: string,
  nodeId?: string,
) {
  const r: TagReport = await c.call(path + '?run=' + run)
  const group = r.groups.find((g) => g.label === label)
  assert.ok(group)
  await c.call(path + (sampleId ? '?view=sample' : ''), {
    run,
    label,
    action,
    sampleId,
    nodeId,
    nodeRevision: nodeId && r.nodes.find((n) => n.id === nodeId)!.revision,
    revision: group.revision,
    runRevision: r.runRevision,
  })
}

test('仅显式开启队列才返回每行计数，未匹配、同名歧义和推荐均未审，标签归一后计数且不泄露原文', async (t) => {
  const { admin } = await environment(t)
  await create(admin, '候选实体')
  await create(admin, '重名实体', 'process')
  await create(admin, '重名实体', 'organization')
  const a = await upload(admin, 'A', [
    {
      sampleId: 'external',
      userText: '敏感原话',
      ontologyTags: ['候选实体', '重名实体', 'ＡＣＭＥ  标签', 'acme 标签'],
    },
    { sampleId: 'blank', success: true },
  ])
  const full: TagReport = await admin.call(path + '?run=A')
  assert.deepEqual(
    full.groups.map((g) => g.status),
    ['suggested', 'ambiguous', 'unmatched'],
  )
  const legacy = { runRevision: a.run.revision, nodes: [] }
  assert.deepEqual(await admin.call(single), legacy)
  assert.deepEqual(await queue(admin), { ...legacy, queue: { [a.a[0].id]: counts(3) } })
  const b = await upload(admin, 'B', [{ sampleId: 'blank', success: false }])
  assert.deepEqual(await queue(admin, path + '?run=B&view=confirmed'), {
    runRevision: b.run.revision,
    nodes: [],
    queue: {},
  })
})

test('两侧外部 ID 相同也按各自样本计数，例外、补齐、新增、沿用、重启及实体失效与确认索引一致', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const node = await create(admin, '正式实体')
  const shared = { sampleId: 'same', ontologyTags: '保修|设备|私有标签', userText: '敏感原话' }
  const a = await upload(admin, 'A', [shared, { sampleId: 'other', ontologyTags: '保修|设备' }])
  const b = await upload(admin, 'B', [shared])
  const [first, second] = a.a.map((s) => s.id)
  const peer = b.a[0].id
  assert.notEqual(first, peer)
  await decide(admin, 'A', '保修', 'confirm', undefined, node.id)
  await decide(admin, 'A', '设备', 'confirm', undefined, node.id)
  await decide(admin, 'A', '保修', 'ignore', first)
  await decide(admin, 'B', '保修', 'ignore')
  await decide(admin, 'B', '设备', 'ignore')
  await decide(admin, 'B', '私有标签', 'confirm', peer, node.id)
  const before = await queue(admin, both)
  assert.deepEqual(before.queue, {
    [first]: counts(1, 0, 1, 1),
    [second]: counts(0, 0, 2),
    [peer]: counts(0, 0, 1, 2),
  })
  assert.deepEqual(before, { ...(await admin.call(both)), queue: before.queue })
  assert.deepEqual(before.nodes[0].sampleIds.toSorted(), [first, second, peer].toSorted())
  assert.doesNotMatch(JSON.stringify(before), /私有标签|保修|设备|敏感原话|未公开实体说明|same/)
  const next = await upload(admin, 'A', [
    { sampleId: 'same', responseMs: 0 },
    { sampleId: 'extra', ontologyTags: '保修|新标签' },
  ])
  const extra = next.a.find((s) => s.data.sampleId === 'extra')!.id
  const pending = await queue(admin, both)
  assert.equal(pending.runRevision, next.run.revision)
  assert.equal(pending.otherRevision, b.run.revision)
  assert.deepEqual(pending.queue, {
    [first]: counts(1, 2),
    [second]: counts(0, 0, 2),
    [extra]: counts(1, 1),
    [peer]: counts(0, 0, 1, 2),
  })
  assert.deepEqual(pending.nodes[0].sampleIds.toSorted(), [second, peer].toSorted())
  await decide(admin, 'A', '设备', 'accept', first)
  await decide(admin, 'A', '保修', 'confirm', undefined, node.id)
  // The stale per-sample override still masks the newly confirmed default.
  const partial = await queue(admin, both)
  assert.deepEqual(partial.queue?.[first], counts(1, 1, 1))
  assert.deepEqual(partial.queue?.[extra], counts(1, 0, 1))
  await reopenWorkspace()
  assert.deepEqual(await queue(admin, both), partial)
  await decide(admin, 'A', '保修', 'reset', first)
  assert.deepEqual((await queue(admin)).queue?.[first], counts(1, 0, 2))
  await admin.call(
    nodes + '/' + node.id,
    { name: '实体更名', type: node.type, revision: node.revision },
    200,
    'PUT',
  )
  const expired = await queue(admin, both)
  assert.deepEqual(expired.nodes, [])
  assert.deepEqual(expired.queue, {
    [first]: counts(1, 2),
    [second]: counts(0, 2),
    [extra]: counts(1, 1),
    [peer]: counts(0, 1, 0, 2),
  })
})

test('队列只允许管理和运营读取本租户，拒绝非 confirmed、未知开关、重复参数与跨视图复用', async (t) => {
  const { admin, browser, account, guest } = await environment(t)
  const rows = [{ sampleId: 'external', ontologyTags: '测试标签' }]
  const origin = await upload(admin, 'A', rows)
  await decide(admin, 'A', '测试标签', 'ignore')
  const url = single + '&queue=1'
  await browser().call(url, undefined, 401)
  for (const user of [guest, await account('customer'), await account('agent')])
    await user.call(url, undefined, 403)
  assert.deepEqual(await queue(await account('operator')), {
    runRevision: origin.run.revision,
    nodes: [],
    queue: { [origin.a[0].id]: counts(0, 0, 0, 1) },
  })
  for (const invalid of [
    path + '?run=A&queue=1',
    path + '?run=A&view=reviewed&queue=1',
    single + '&queue=0',
    single + '&queue=true',
    single + '&queue=',
    url + '&queue=1',
    url + '&other=A',
    url + '&sampleId=' + origin.a[0].id,
  ])
    await admin.call(invalid, undefined, 400)
  const password = credential()
  await admin.call('/tenants', { slug: 'queue-test', name: '独立租户', password }, 201)
  const peer = browser(false, 'queue-test')
  await peer.call('/auth/login', { name: 'admin', password })
  const other = await upload(peer, 'A', rows)
  assert.notEqual(other.a[0].id, origin.a[0].id)
  assert.deepEqual(await queue(peer), {
    runRevision: other.run.revision,
    nodes: [],
    queue: { [other.a[0].id]: counts(1) },
  })
})
