import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import { unpackQueue, type CompactQueue } from '../evidenceCompact.ts'
import type { ConfirmedTags, TagReport } from '../evidenceOntology.ts'
import { manualNodeTypes, type Ontology, type NodeType, type OntologySource } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const route = '/evidence/ontology'
const legacy = '&view=confirmed&queue=1'
const compact = legacy + '&layout=compact'
const read = (c: Client, query: string): Promise<CompactQueue> => c.call(route + '?' + query + compact)
const report = (c: Client, query: string): Promise<EvidenceReport> => c.call('/evidence/report?' + query)
const upload = (c: Client, run: string, rows: object[]) => c.call('/evidence/import', { run, rows })

async function roundTrip(c: Client, query = 'run=A') {
  const data = await report(c, query)
  const original: ConfirmedTags = await c.call(route + '?' + query + legacy)
  const wire = await read(c, query)
  assert.equal(wire.layout, 'compact')
  assert.equal(wire.size, Object.keys(wire.counts).length)
  assert.ok(!('queue' in wire))
  const decoded = unpackQueue(wire, data)
  assert.deepEqual(decoded, original)
  return { data, wire, decoded }
}
async function review(
  c: Client,
  run: string,
  label: string,
  action: 'confirm' | 'ignore' | 'accept' | 'reset',
  sampleId?: string,
  nodeId?: string,
) {
  const r: TagReport = await c.call(route + '?run=' + run)
  const g = r.groups.find((g) => g.label === label)!
  await c.call(route + (sampleId ? '?view=sample' : ''), {
    run,
    label,
    action,
    sampleId,
    nodeId,
    nodeRevision: nodeId && r.nodes.find((n) => n.id === nodeId)!.revision,
    runRevision: r.runRevision,
    revision: g.revision,
  })
}

test('全未审批次只传空计数，按原报告恢复每条标签数，旧接口不增加压缩字段', async (t) => {
  const { admin } = await environment(t)
  const rows = Array.from({ length: 40 }, (_, i) => ({
    sampleId: 'business-' + i,
    ontologyTags: ['ＡＢＣ   标签', 'abc 标签', '未公开标签' + i],
    userText: '未公开客户原话',
  }))
  await upload(admin, 'A', [...rows, { sampleId: 'plain', success: true }])
  const { data, wire, decoded } = await roundTrip(admin)
  assert.deepEqual(wire.counts, {})
  assert.doesNotMatch(JSON.stringify(wire), /未公开|标签|business-/)
  assert.ok(JSON.stringify(wire).length < JSON.stringify(decoded).length / 2)
  const revisions = { runRevision: data.run.revision }
  assert.deepEqual(decoded, {
    ...revisions,
    nodes: [],
    queue: Object.fromEntries(
      data.a.slice(0, 40).map(({ id }) => [id, { unreviewed: 2, stale: 0, confirmed: 0, ignored: 0 }]),
    ),
  })
  assert.deepEqual(await admin.call(route + '?run=A&view=confirmed'), { ...revisions, nodes: [] })
  for (const view of ['', '&view=reviewed']) {
    const old = await admin.call(route + '?run=A' + view)
    assert.deepEqual(Object.keys(old).sort(), ['groups', 'nodes', 'runRevision', 'truncated'])
    assert.equal(old.groups.length, view ? 0 : 41)
  }
})

test('一条样本的十二个标签可分别绑定规则、同名文章、共享分类与关键词及手工实体，不带出内部字段', async (t) => {
  const { admin } = await environment(t)
  const article = {
    title: '同名条款',
    keywords: ['共用关键词'],
    category: '共用分类',
    content: '私有正文',
  }
  await admin.call('/knowledge/tenant/documents/a', article, 200, 'PUT')
  await admin.call('/knowledge/platform/documents/a', { ...article, publish: true }, 200, 'PUT')
  for (const type of manualNodeTypes)
    await admin.call('/knowledge/ontology/nodes', { type, name: '手工-' + type, description: '内部说明' })
  const graph: Ontology = await admin.call('/knowledge/ontology')
  function find(type: NodeType, source: OntologySource, name?: string) {
    const node = graph.nodes.find((n) => n.type === type && n.source === source && (!name || n.name === name))
    assert.ok(node, type + '/' + source)
    return node
  }
  const picked = [
    find('document', 'platform', article.title),
    find('document', 'tenant', article.title),
    find('category', 'shared', article.category),
    find('keyword', 'shared', article.keywords[0]),
    find('intent', 'rule'),
    find('capability', 'rule'),
    find('keyword', 'rule'),
    ...manualNodeTypes.map((type) => find(type, 'manual', '手工-' + type)),
  ]
  const labels = picked.map((_, i) => '样本内部标签' + i)
  await upload(admin, 'A', [{ sampleId: 'private-id', ontologyTags: labels }])
  for (const [i, node] of picked.entries()) await review(admin, 'A', labels[i], 'confirm', undefined, node.id)
  const { data, wire, decoded } = await roundTrip(admin)
  assert.equal(wire.size, 1)
  assert.deepEqual(Object.values(wire.counts), [[0, 12, 0]])
  assert.deepEqual(
    decoded.nodes,
    picked.map(({ id, type, source, name }) => ({
      id,
      type,
      source,
      name,
      sampleIds: [data.a[0].id],
    })),
  )
  for (const node of wire.nodes)
    assert.deepEqual(Object.keys(node).sort(), ['id', 'name', 'refs', 'source', 'type'])
  assert.doesNotMatch(JSON.stringify(wire), /私有正文|内部说明|样本内部标签|private-id/)
})

test('同一外部标识的两侧独立计数，忽略例外、过期变更、逐条沿用和双向比对与完整队列一致', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const graph: Ontology = await admin.call('/knowledge/ontology/nodes', {
    type: 'concept',
    name: '售后实体',
    description: '未公开说明',
  })
  const node = graph.nodes.find((n) => n.name === '售后实体')!
  const same = { sampleId: 'external', ontologyTags: '保修|设备|未处置', userText: '客户原话' }
  await upload(admin, 'A', [same, { sampleId: 'additional', ontologyTags: '保修|设备' }])
  await upload(admin, 'B', [{ sampleId: 'plain', success: false }, same])
  const ab = 'run=A&other=B'
  const start = await report(admin, ab)
  const [first, second] = start.a.map((s) => s.id)
  const peer = start.b[1].id
  assert.notEqual(peer, first)
  const ids = [...start.a, ...start.b].map((s) => s.id)
  function ref(id: string) {
    const prefix = id.slice(0, 8)
    return ids.some((other) => other !== id && other.startsWith(prefix)) ? id : prefix
  }
  await review(admin, 'A', '保修', 'confirm', undefined, node.id)
  await review(admin, 'A', '设备', 'confirm', undefined, node.id)
  await review(admin, 'A', '保修', 'ignore', first)
  await review(admin, 'B', '保修', 'ignore')
  await review(admin, 'B', '设备', 'confirm', peer, node.id)
  const { wire, decoded } = await roundTrip(admin, ab)
  assert.deepEqual(wire.counts, {
    [ref(first)]: [0, 1, 1],
    [ref(second)]: [0, 2, 0],
    [ref(peer)]: [0, 1, 1],
  })
  assert.deepEqual(wire.nodes[0].refs.toSorted(), [first, second, peer].map(ref).toSorted())
  assert.ok(!('sampleIds' in wire.nodes[0]))
  assert.deepEqual(decoded.queue, {
    [first]: { unreviewed: 1, stale: 0, confirmed: 1, ignored: 1 },
    [second]: { unreviewed: 0, stale: 0, confirmed: 2, ignored: 0 },
    [peer]: { unreviewed: 1, stale: 0, confirmed: 1, ignored: 1 },
  })
  assert.deepEqual(decoded.nodes[0].sampleIds.toSorted(), [first, second, peer].toSorted())
  assert.doesNotMatch(JSON.stringify(wire), /保修|设备|未处置|外部|external|客户原话|未公开说明/)
  await upload(admin, 'A', [{ sampleId: 'external', success: false }])
  const pending = await roundTrip(admin, ab)
  assert.throws(() => unpackQueue(wire, pending.data))
  assert.deepEqual(pending.wire.counts[ref(first)], [2, 0, 0])
  assert.deepEqual(pending.decoded.queue?.[first], { unreviewed: 1, stale: 2, confirmed: 0, ignored: 0 })
  assert.deepEqual(pending.decoded.queue?.[peer], decoded.queue?.[peer])
  assert.deepEqual(pending.decoded.nodes[0].sampleIds.toSorted(), [second, peer].toSorted())
  await review(admin, 'A', '设备', 'accept', first)
  await review(admin, 'A', '保修', 'confirm', undefined, node.id)
  const accepted = await roundTrip(admin, 'run=B&other=A')
  assert.throws(() => unpackQueue(accepted.wire, pending.data))
  assert.deepEqual(accepted.decoded.queue?.[first], { unreviewed: 1, stale: 1, confirmed: 1, ignored: 0 })
  await reopenWorkspace()
  await review(admin, 'A', '保修', 'reset', first)
  const restored = await roundTrip(admin, ab)
  assert.deepEqual(restored.decoded.queue?.[first], { unreviewed: 1, stale: 0, confirmed: 2, ignored: 0 })
})

test('重置后的版本锁不产生计数，有效的单样本例外仍能穿透已重置默认', async (t) => {
  const { admin } = await environment(t)
  await upload(
    admin,
    'A',
    ['one', 'two'].map((sampleId) => ({ sampleId, ontologyTags: '保修' })),
  )
  const { data } = await roundTrip(admin)
  const [first, second] = data.a.map((s) => s.id)
  await review(admin, 'A', '保修', 'ignore')
  await review(admin, 'A', '保修', 'ignore', first)
  await review(admin, 'A', '保修', 'reset')
  const partial = await roundTrip(admin)
  assert.equal(partial.wire.size, 1)
  assert.deepEqual(partial.decoded.queue, {
    [first]: { unreviewed: 0, stale: 0, confirmed: 0, ignored: 1 },
    [second]: { unreviewed: 1, stale: 0, confirmed: 0, ignored: 0 },
  })
  await review(admin, 'A', '保修', 'reset', first)
  const cleared = await roundTrip(admin)
  assert.deepEqual(cleared.wire.counts, {})
  assert.equal(cleared.decoded.queue?.[first].unreviewed, 1)
  const saved = await admin.call(route + '?run=A&view=reviewed')
  assert.ok(saved.groups[0].revision)
})

test('压缩格式严格绑定 confirmed 队列，拒绝缺参、重复或未知值，跨角色及跨租户隔离', async (t) => {
  const { admin, account, guest, browser } = await environment(t)
  const rows = [{ sampleId: 'same', ontologyTags: '保修' }]
  await upload(admin, 'A', rows)
  await review(admin, 'A', '保修', 'ignore')
  const base = route + '?run=A'
  await browser().call(base + compact, undefined, 401)
  for (const c of [guest, await account('customer'), await account('agent')])
    await c.call(base + compact, undefined, 403)
  const operator = await roundTrip(await account('operator'))
  assert.equal(operator.decoded.queue?.[operator.data.a[0].id].ignored, 1)
  for (const suffix of [
    '&layout=compact',
    '&view=confirmed&layout=compact',
    '&queue=1&layout=compact',
    '&view=reviewed&queue=1&layout=compact',
    '&view=confirmed&queue=0&layout=compact',
    legacy + '&layout=',
    legacy + '&layout=full',
    compact + '&layout=compact',
    compact + '&queue=1',
    compact + '&other=A',
    compact + '&unexpected=1',
  ])
    await admin.call(base + suffix, undefined, 400)
  const password = credential()
  await admin.call('/tenants', { slug: 'queue-compact', name: '另一个租户', password }, 201)
  const tenant = browser(false, 'queue-compact')
  await tenant.call('/auth/login', { name: 'admin', password })
  await upload(tenant, 'A', rows)
  const own = await roundTrip(tenant)
  assert.deepEqual(own.wire.counts, {})
  assert.notEqual(own.data.run.revision, operator.data.run.revision)
  assert.throws(() => unpackQueue(own.wire, operator.data))
  assert.deepEqual(own.decoded.queue, {
    [own.data.a[0].id]: { unreviewed: 1, stale: 0, confirmed: 0, ignored: 0 },
  })
  assert.deepEqual(await read(admin, 'run=A'), operator.wire)
})
