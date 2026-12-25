import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { NodeType, Ontology } from '../ontology.ts'
import { knowledgeGraph } from '../server/knowledgeGraph.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { recallKnowledge } from '../server/knowledgeRecall.ts'
import { environment } from './httpFixture.ts'

const base = '/knowledge/ontology'
const tenant = '/knowledge/tenant/documents/'
const document = (title: string, publish = true) => ({
  title,
  keywords: ['不可桥接的标签'],
  content: '客服答复',
  publish,
})
function id(graph: Ontology, type: NodeType, name: string) {
  const node = graph.nodes.find((n) => n.name === name && n.type === type)
  assert.ok(node)
  return node.id
}
async function fixture(t: TestContext) {
  const { admin, dir } = await environment(t)
  const db = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  t.after(() => db.close())
  const index = knowledgeGraph(db)
  const add = async (name: string, type: NodeType = 'concept') =>
    id(await admin.call(base + '/nodes', { name, type, description: '绝不索引的内部说明' }), type, name)
  const connect = async (from: string, type: string, to: string) =>
    admin.call(base + '/edges', { from, type, to, description: '绝不索引的关系说明' })
  return { db, index, admin, add, connect }
}

test('人工实体按完整名称召回，支持一次同义词及反向适用关系，跨连接改名和撤回立即生效', async (t) => {
  const { db, index, admin, add, connect } = await fixture(t)
  const query = '请问，Ａ-１３会员续约是什么？'
  const lookup = (q = query) => index.search(q, [])
  await admin.call(tenant + 'a', document('老客续期规则', false), 200, 'PUT')
  const main = await add('会员续约', 'policy')
  const alias = await add('A-13会员续约', 'product')
  const other = await add('年卡续约')
  const graph: Ontology = await admin.call(base)
  const article = id(graph, 'document', '老客续期规则')
  await connect(article, 'appliesTo', main)
  assert.deepEqual(lookup(), [])
  const before = index.version()
  await connect(main, 'synonym', alias)
  await connect(other, 'synonym', alias)
  assert.ok(index.version() > before)
  assert.deepEqual(lookup(), [], '草稿不能作答')
  const clock = index.version()
  await admin.call(tenant + 'a', document('老客续期规则'), 200, 'PUT')
  assert.equal(index.version(), clock, '单独发布文档无须重建关系图')
  const expected = [
    {
      entityId: article,
      anchor: 'A-13会员续约',
      via: '会员续约',
      reverse: [true, true],
      relations: ['synonym', 'appliesTo'],
    },
  ]
  assert.deepEqual(lookup(), expected)
  assert.deepEqual(lookup('会员续约'), [
    { entityId: article, anchor: '会员续约', relations: ['appliesTo'], reverse: [true] },
  ])
  assert.deepEqual(lookup('我不想问退款，而是Ａ-１３会员续约'), expected)
  for (const q of [
    '年卡续约',
    '非会员续约',
    'A13会员续约',
    '北京门店会员续约',
    '我不想问会员续约',
    '绝不索引的内部说明',
    '绝不索引的关系说明',
    '不可桥接的标签',
  ])
    assert.deepEqual(lookup(q), [], q)
  db.exec("BEGIN; DELETE FROM ontology_edges WHERE type='appliesTo'")
  assert.deepEqual(lookup(), [])
  db.exec('ROLLBACK')
  const entity = graph.nodes.find((n) => n.id === alias)!
  await admin.call(
    base + '/nodes/' + alias,
    { name: '新版年卡', type: 'product', revision: entity.revision },
    200,
    'PUT',
  )
  assert.deepEqual(lookup(), [])
  assert.deepEqual(
    lookup('新版年卡'),
    [{ ...expected[0], anchor: '新版年卡' }],
    '回滚版本不能污染同序号的后续提交',
  )
  await admin.call(tenant + 'a/withdraw', {})
  assert.deepEqual(lookup('新版年卡'), [])
  await admin.call(tenant + 'a', document('老客续期规则'), 200, 'PUT')
  assert.equal(lookup('新版年卡').length, 1)
  await admin.call(tenant + 'a', undefined, 200, 'DELETE')
  await admin.call(tenant + 'a', document('老客续期规则'), 200, 'PUT')
  assert.deepEqual(lookup('新版年卡'), [], '复用文档业务编号不得继承关系')
})

test('文档邻域只沿明确关系扩展，禁止文档和自动节点作桥，链路去重且避免同名歧义', async (t) => {
  const { index, admin, add, connect } = await fixture(t)
  for (const key of ['a', 'b', 'c', 'd', 'e'])
    await admin.call(tenant + key, document('指南' + key), 200, 'PUT')
  const graph: Ontology = await admin.call(base)
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((key) => id(graph, 'document', '指南' + key))
  const keyword = id(graph, 'keyword', '不可桥接的标签')
  const topic = await add('权益卡', 'product')
  await connect(a, 'references', b)
  await connect(a, 'related', b)
  await connect(b, 'requires', c)
  await connect(a, 'references', keyword)
  await connect(keyword, 'references', c)
  await connect(a, 'references', topic)
  await connect(topic, 'references', d)
  const linked: Ontology = await connect(d, 'related', e)
  const results = [
    { entityId: b, seed: a, relations: ['references'] },
    { entityId: d, seed: a, via: '权益卡', reverse: [false, false], relations: ['references', 'references'] },
  ]
  assert.deepEqual(index.search('没有命中实体', [a, a]), results)
  assert.deepEqual(index.search('', [c]), [], '文档之间的依赖不可逆向推断')
  assert.deepEqual(index.search('', [keyword]), [], '自动关键词不可作种子')
  assert.deepEqual(
    index.search('', [a], (key) => key === a || key === d),
    [results[1]],
  )
  assert.deepEqual(
    index.search('', [a], (key) => key === d),
    [],
    '已撤回种子不能扩展',
  )
  assert.deepEqual(
    index
      .search('权益卡', [])
      .map((row) => row.entityId)
      .sort(),
    [a, d].sort(),
  )
  await add('权益卡', 'concept')
  assert.deepEqual(index.search('权益卡', []), [])
  const edge = linked.edges.find((s) => s.from === a && s.to === b && s.type === 'references')!
  await admin.call(base + '/edges/' + edge.id, { revision: edge.revision }, 200, 'DELETE')
  assert.equal(index.search('', [a]).find((row) => row.entityId === b)?.relations[0], 'related')
  const entity = linked.nodes.find((n) => n.id === topic)!
  await admin.call(base + '/nodes/' + topic, { revision: entity.revision }, 200, 'DELETE')
  assert.deepEqual(index.search('', [a]), [{ entityId: b, seed: a, relations: ['related'] }])
})

test('高出度图谱限制候选数量和探测成本，不按数据库物理顺序改变结果', async (t) => {
  const { db, index, add } = await fixture(t)
  const origin = await add('密集主题')
  const key = (i: number) => i.toString(16).padStart(32, '0')
  const edge = db.prepare(
    "INSERT INTO ontology_edges(id,type,origin,target,description,revision) VALUES(?,'references',?,?, '',?)",
  )
  db.exec('BEGIN')
  for (let i = 500; i > 0; i--) edge.run(key(i), origin, key(i), key(0))
  db.exec('COMMIT')
  let probes = 0
  assert.deepEqual(
    index.search('密集主题', [], () => {
      probes++
      return false
    }),
    [],
  )
  assert.equal(probes, 128)
  assert.deepEqual(
    index.search('密集主题', [], (id) => id === key(1)),
    [{ entityId: key(1), anchor: '密集主题', relations: ['references'], truncated: true }],
  )
  const expected = Array.from({ length: 16 }, (_, i) => ({
    entityId: key(i + 1),
    anchor: '密集主题',
    relations: ['references'],
  }))
  const limited = expected.map((item) => ({ ...item, truncated: true }))
  assert.deepEqual(
    index.search('密集主题', [], () => true),
    limited,
  )
  db.exec('PRAGMA reverse_unordered_selects=1')
  assert.deepEqual(
    knowledgeGraph(db).search('密集主题', [], () => true),
    limited,
  )
  for (const count of [129, 128]) {
    db.prepare('DELETE FROM ontology_edges WHERE target>?').run(key(count))
    assert.deepEqual(
      index.search('密集主题', [], (id) => id === key(128)),
      [{ ...expected[0], entityId: key(128), ...(count > 128 && { truncated: true }) }],
      '已缓存的第 129 条边仅用于区分刚好耗尽与仍有候选',
    )
  }
  db.prepare('DELETE FROM ontology_edges WHERE target>?').run(key(16))
  assert.deepEqual(
    index.search('密集主题', [], () => true),
    expected,
  )
})

test('跨库合并先保留完整的种子数量，只有超出八个时路径才标记截断', async (t) => {
  const { index, admin, add, connect } = await fixture(t)
  const query = '银杏续约'
  const anchor = await add(query)
  await admin.call(tenant + 'a', document('续约指南'), 200, 'PUT')
  const article = id(await admin.call(base), 'document', '续约指南')
  await connect(anchor, 'references', article)
  const local = makeIndex('tenant', { enabled: false })
  const shared = makeIndex('platform', { enabled: false })
  const pub = { publishedAt: 0, freshnessAt: 0 }
  function publish(library: typeof local, id: string) {
    library.index(id, { id, title: query, keywords: [], content: id }, pub)
  }
  publish(local, article)
  for (let i = 1; i < 8; i++) publish(i % 2 ? local : shared, 'entry' + i)
  const lookup = () => {
    const { hits, recall } = recallKnowledge(query, 1, { found: false }, local, shared, index, true)
    const path = hits.find((hit) => hit.entityId === article)?.retrieval?.graph
    assert.equal(path?.anchor, query)
    return [recall?.lexical, !!path?.truncated]
  }
  assert.deepEqual(lookup(), [8, false])
  publish(shared, 'entry8')
  assert.deepEqual(lookup(), [9, true])
  shared.index('entry8')
  assert.deepEqual(lookup(), [8, false], '缓存的关系不应保存上次查询的截断标记')
})

test('两跳路径保留桥接实体及逐边方向，改名、反向和权限变化不会沿用旧路径', async (t) => {
  const { index, admin, add, connect } = await fixture(t)
  for (const key of ['a', 'b']) await admin.call(tenant + key, document('资料' + key), 200, 'PUT')
  const graph: Ontology = await admin.call(base)
  const a = id(graph, 'document', '资料a'),
    b = id(graph, 'document', '资料b')
  const topic = await add('手续说明')
  await connect(a, 'references', topic)
  const linked: Ontology = await connect(b, 'references', topic)
  const expected = {
    seed: a,
    entityId: b,
    via: '手续说明',
    relations: ['references', 'references'],
    reverse: [false, true],
  }
  assert.deepEqual(index.search('', [a]), [expected])
  assert.deepEqual(
    index.search('', [a], (key) => key === a),
    [],
  )
  const revision = linked.nodes.find((n) => n.id === topic)!.revision
  const updated: Ontology = await admin.call(
    base + '/nodes/' + topic,
    { name: '办理手续', type: 'concept', revision },
    200,
    'PUT',
  )
  assert.deepEqual(index.search('', [a]), [{ ...expected, via: '办理手续' }])
  const relation = updated.edges.find((e) => e.from === b && e.to === topic)!
  await admin.call(
    base + '/edges/' + relation.id,
    { from: topic, to: b, type: 'references', revision: relation.revision },
    200,
    'PUT',
  )
  assert.deepEqual(index.search('', [a]), [{ ...expected, via: '办理手续', reverse: [false, false] }])
})
