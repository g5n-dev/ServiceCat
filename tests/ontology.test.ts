import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ontologyLimits as limits, type Ontology, type NodeType, type EdgeType } from '../ontology.ts'
import { library } from '../server/knowledge.ts'
import { ontology } from '../server/ontology.ts'
import { seed } from '../server/seed.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

const route = '/knowledge/ontology',
  nodes = route + '/nodes',
  tags = route + '/tags',
  edges = route + '/edges'
const tenant = '/knowledge/tenant/documents/a',
  platform = '/knowledge/platform/documents/a'
const article = {
  title: '退款说明',
  keywords: ['退款', '退款', 'Ｒｅｆｕｎｄ'],
  content: '原路退回，正文不加载到图谱',
  category: '售后',
}
type Client = Awaited<ReturnType<typeof environment>>['admin']
async function read(client: Client): Promise<Ontology> {
  const graph: Ontology = await client.call(route)
  const ids = new Set(graph.nodes.map((n) => n.id))
  assert.equal(ids.size, graph.nodes.length)
  assert.equal(new Set(graph.edges.map((e) => e.id)).size, graph.edges.length)
  assert.ok(graph.edges.every((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to))
  return graph
}
function find(g: Ontology, type: NodeType, name: string) {
  const n = g.nodes.find((n) => n.type === type && n.name === name)
  assert.ok(n, type + ' ' + name)
  return n
}
function link(g: Ontology, from: string, type: EdgeType, to: string) {
  const items = g.edges.filter((e) => e.type === type && e.from === from && e.to === to)
  assert.equal(items.length, 1, type)
  return items[0]
}
async function enterprise(admin: Client, client: Client, slug: string) {
  const password = credential()
  await admin.call('/tenants', { slug, name: '企业' + slug, password }, 201)
  await client.call('/auth/login', { name: 'admin', password })
}
async function turn(client: Client) {
  const { id } = await client.call('/sessions', {}, 201)
  await client.call('/sessions/' + id + '/messages', { text: '营业时间，客户原话不应进入本体' })
  const state: State = await client.call('/state')
  const session = state.sessions.find((s) => s.id === id)!
  return { sessionId: session.id, messageId: session.messages.find((m) => m.role === 'user')!.id }
}

test('案例标签按租户隔离，只有管理与运营可写，重复提交不改署名，重绑后旧删除请求失效', async (t) => {
  const { admin, browser, guest, account, store, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const other = browser(false, 'maple')
  await enterprise(admin, other, 'maple')
  const visitor = browser(true, 'maple')
  await visitor.call('/auth/guest', {})
  const own = await turn(guest),
    peer = await turn(visitor)
  const nodeId = find(await admin.call(nodes, { type: 'policy', name: '客服时间' }), 'policy', '客服时间').id
  const input = { ...own, nodeId }
  const audit = () => store.state.events.filter((e) => e.type === 'knowledge.ontology')
  const before = audit().length
  const created: Ontology = await operator.call(tags, input)
  const item = created.tags?.[0]
  assert.ok(item && item.at > 0 && /^[a-f0-9]{32}$/.test(item.id))
  assert.deepEqual(created.tags, [{ ...input, by: 'operator', id: item.id, at: item.at }])
  assert.deepEqual(await admin.call(tags, input), created)
  const remove = tags + '/' + item.id
  await browser().call(tags, input, 401)
  await browser().call(remove, undefined, 401, 'DELETE')
  for (const user of [guest, await account('agent'), await account('customer')]) {
    await user.call(tags, input, 403)
    await user.call(remove, undefined, 403, 'DELETE')
  }
  const otherNode = find(await read(other), 'intent', '申请退款').id
  await other.call(tags, { ...own, nodeId: otherNode }, 400)
  await other.call(tags, { ...peer, nodeId }, 400)
  await other.call(remove, undefined, 409, 'DELETE')
  assert.deepEqual((await read(other)).tags ?? [], [])
  const otherGraph: Ontology = await other.call(tags, { ...peer, nodeId: otherNode })
  assert.equal(otherGraph.tags?.length, 1)
  assert.equal(audit().length, before + 1)
  assert.doesNotMatch(JSON.stringify([created, audit()]), /客户原话/)
  await reopenWorkspace()
  assert.deepEqual(await read(operator), created)
  assert.deepEqual(await read(other), otherGraph)
  await admin.call(remove, undefined, 200, 'DELETE')
  const next: Ontology = await admin.call(tags, input)
  const rebound = next.tags?.[0]
  assert.ok(rebound && rebound.id !== item.id)
  await operator.call(remove, undefined, 409, 'DELETE')
  assert.deepEqual(await read(admin), next)
  await operator.call(tags + '/' + rebound.id, undefined, 200, 'DELETE')
  assert.deepEqual((await read(admin)).tags ?? [], [])
  assert.deepEqual(await read(other), otherGraph)
})

test('标签只接受正式客户消息引用，拒绝错配、模拟轮次、流式片段及客户端伪造元数据', async (t) => {
  const { guest, admin, store } = await environment(t)
  const first = await turn(guest),
    second = await turn(guest)
  const graph = await read(admin)
  const input = { ...first, nodeId: graph.nodes[0].id }
  const session = store.getSession(first.sessionId)!
  const message = session.messages.find((m) => m.id === first.messageId)!
  for (const patch of [
    { sessionId: second.sessionId },
    { messageId: session.messages.find((m) => m.role === 'assistant')!.id },
    { messageId: 'a'.repeat(129) },
    { sessionId: '' },
    { nodeId: '0'.repeat(32) },
    { by: 'admin' },
    { text: '自填原话' },
    { at: 1 },
  ])
    await admin.call(tags, { ...input, ...patch }, 400)
  await admin.call(tags + '/bad-id', undefined, 400, 'DELETE')
  for (const field of ['demo', 'sandbox'] as const) {
    session[field] = true
    await admin.call(tags, input, 400)
    delete session[field]
  }
  session.simulation = { delayMs: 0, fail: false }
  await admin.call(tags, input, 400)
  delete session.simulation
  message.streaming = true
  await admin.call(tags, input, 400)
  delete message.streaming
  assert.deepEqual(await read(admin), graph)
  assert.equal((await admin.call(tags, input)).tags.length, 1)
})

test('手动实体删除、企业文档重建和平台撤回均解除标签，保留其余绑定', async (t) => {
  const { admin, browser, reopenWorkspace } = await environment(t)
  const user = browser(false, 'pines')
  await enterprise(admin, user, 'pines')
  const guest = browser(true, 'pines')
  await guest.call('/auth/guest', {})
  const ref = await turn(guest)
  await admin.call(platform, { ...article, title: '平台政策', publish: true }, 200, 'PUT')
  await user.call(tenant, article, 200, 'PUT')
  const graph: Ontology = await user.call(nodes, { type: 'product', name: '会员卡' })
  const manual = find(graph, 'product', '会员卡')
  const own = find(graph, 'document', article.title)
  const shared = find(graph, 'document', '平台政策')
  const keep = find(graph, 'intent', '申请退款')
  for (const node of [manual, own, shared, keep]) await user.call(tags, { ...ref, nodeId: node.id })
  await user.call(tenant, { ...article, title: '更名' }, 200, 'PUT')
  assert.equal((await read(user)).tags?.length, 4)
  await user.call(nodes + '/' + manual.id, { revision: manual.revision }, 200, 'DELETE')
  await user.call(tenant, undefined, 200, 'DELETE')
  await user.call(tenant, article, 200, 'PUT')
  await admin.call(platform + '/withdraw', {})
  await admin.call(platform, { ...article, title: '平台政策', publish: true }, 200, 'PUT')
  await reopenWorkspace()
  const current = await read(user)
  assert.deepEqual(
    current.tags?.map((tag) => tag.nodeId),
    [keep.id],
  )
  for (const node of [manual, own, shared]) await user.call(tags, { ...ref, nodeId: node.id }, 400)
})

test('标签单轮上限允许幂等重试，不占用其他轮次，过期清理释放配额', async (t) => {
  const { admin, guest, dir, store } = await environment(t)
  const first = await turn(guest),
    second = await turn(guest)
  const ids = (await read(admin)).nodes.map((node) => node.id)
  assert.ok(ids.length > limits.tagsPerTurn)
  const next = ids[limits.tagsPerTurn]
  for (const nodeId of ids.slice(0, limits.tagsPerTurn)) await admin.call(tags, { ...first, nodeId })
  const full: Ontology = await admin.call(tags, { ...first, nodeId: ids[0] })
  assert.equal(full.tags?.length, limits.tagsPerTurn)
  await admin.call(tags, { ...first, nodeId: next }, 400)
  await admin.call(tags, { ...second, nodeId: next })
  const db = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  const expired = full.tags![0].id
  const at = Date.now() - (store.state.settings.retentionDays + 1) * 86400000
  try {
    db.prepare('UPDATE ontology_case_tags SET at=? WHERE id=?').run(at, expired)
  } finally {
    db.close()
  }
  const current: Ontology = await admin.call(tags, { ...first, nodeId: next })
  assert.equal(current.tags?.length, limits.tagsPerTurn + 1)
  assert.ok(!current.tags?.some((tag) => tag.id === expired))
  assert.equal(current.tags?.filter((tag) => tag.nodeId === next).length, 2)
})

test('由知识、分类、关键词、规则层级及真实能力生成方向正确的图谱，不导出正文和未发布的平台草稿', async (t) => {
  const { admin, store, reopenWorkspace } = await environment(t)
  const child = store.state.rules.find((r) => r.id === 'order.refund')!
  await admin.call('/rules', { ...child, parentId: 'order.query', enabled: false })
  await admin.call(tenant, article, 200, 'PUT')
  await admin.call(platform, { ...article, title: '平台政策', publish: true }, 200, 'PUT')
  await admin.call(
    platform,
    { ...article, title: '内部草稿', category: '草拟', keywords: ['内部标签'] },
    200,
    'PUT',
  )
  const graph = await read(admin)
  assert.equal(graph.truncated, false)
  assert.doesNotMatch(JSON.stringify(graph), /正文|内部草稿|草拟|内部标签|secret|prompt/)
  const own = find(graph, 'document', '退款说明'),
    shared = find(graph, 'document', '平台政策')
  assert.deepEqual([own.status, own.source, own.ref], ['draft', 'tenant', 'a'])
  assert.deepEqual([shared.status, shared.source, shared.ref], ['published', 'platform', 'a'])
  assert.notEqual(own.id, shared.id)
  const category = find(graph, 'category', '售后')
  assert.equal(category.source, 'shared')
  const keyword = find(graph, 'keyword', '退款')
  assert.equal(keyword.source, 'shared')
  const intent = find(graph, 'intent', '申请退款')
  assert.equal(intent.status, 'disabled')
  assert.equal(intent.ref, 'order.refund')
  link(graph, own.id, 'belongsTo', category.id)
  link(graph, shared.id, 'belongsTo', category.id)
  link(graph, own.id, 'hasKeyword', keyword.id)
  link(graph, own.id, 'hasKeyword', find(graph, 'keyword', 'refund').id)
  link(graph, intent.id, 'triggeredBy', keyword.id)
  link(graph, intent.id, 'invokes', find(graph, 'capability', '申请退款').id)
  link(graph, find(graph, 'intent', '订单查询').id, 'hasChild', intent.id)
  await reopenWorkspace()
  assert.deepEqual(await read(admin), graph)
})

test('知识本体仅租户管理员与运营可编辑，跨租户引用、派生节点及过期版本均不可写', async (t) => {
  const { admin, browser, account, guest, reopenWorkspace } = await environment(t)
  const operator = await account('operator'),
    other = browser(false, 'other')
  await enterprise(admin, other, 'other')
  const create = { name: '尊享会员', type: 'product', description: '权益产品' }
  for (const user of [guest, await account('agent')]) {
    await user.call(route, undefined, 403)
    await user.call(nodes, create, 403)
  }
  const mine: Ontology = await operator.call(nodes, create)
  const product = find(mine, 'product', create.name)
  assert.ok(product.revision)
  assert.equal(product.source, 'manual')
  const peer: Ontology = await other.call(nodes, create)
  const theirs = find(peer, 'product', create.name)
  assert.notEqual(theirs.id, product.id)
  await other.call(edges, { type: 'related', from: theirs.id, to: product.id }, 409)
  await other.call(nodes + '/' + product.id, { revision: product.revision }, 409, 'DELETE')
  const derived = find(mine, 'intent', '申请退款')
  await operator.call(nodes + '/' + derived.id, { revision: product.revision }, 409, 'DELETE')
  await operator.call(nodes, { ...create, name: ' 尊享会员 ' }, 400)
  for (const patch of [
    { name: '' },
    { name: '字'.repeat(limits.name + 1) },
    { description: '字'.repeat(limits.description + 1) },
    { type: 'keyword' },
    { source: 'platform' },
    { id: 'fake' },
  ])
    await admin.call(nodes, { ...create, ...patch }, 400)
  const changed: Ontology = await admin.call(
    nodes + '/' + product.id,
    { ...create, name: '升级会员', revision: product.revision },
    200,
    'PUT',
  )
  const updated = find(changed, 'product', '升级会员')
  assert.equal(product.id, updated.id)
  assert.notEqual(product.revision, updated.revision)
  await operator.call(nodes + '/' + product.id, { ...create, revision: product.revision }, 409, 'PUT')
  await operator.call(nodes + '/' + product.id, { revision: product.revision }, 409, 'DELETE')
  await reopenWorkspace()
  assert.deepEqual(await read(operator), changed)
  assert.deepEqual(await read(other), peer)
})

test('关系的方向、重复、循环、变更冲突与级联删除保留独立约束', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const add = async (name: string) =>
    find(await admin.call(nodes, { type: 'concept', name }), 'concept', name)
  const a = await add('A'),
    b = await add('B'),
    c = await add('C')
  await admin.call(nodes, { type: 'concept', name: 'ａ' }, 400)
  const ab = { from: a.id, to: b.id, type: 'contains' }
  const edge = link(await admin.call(edges, ab), a.id, 'contains', b.id)
  assert.equal(edge.source, 'manual')
  await admin.call(edges, ab, 400)
  await admin.call(edges, { ...ab, to: a.id }, 400)
  await admin.call(edges, { ...ab, type: 'hasKeyword' }, 400)
  await admin.call(edges, { ...ab, description: '字'.repeat(501) }, 400)
  await admin.call(edges, { ...ab, from: b.id, to: c.id })
  await admin.call(edges, { ...ab, from: c.id, to: a.id }, 400)
  const path = edges + '/' + edge.id
  const edited: Ontology = await admin.call(
    path,
    { ...ab, type: 'synonym', description: '又称', revision: edge.revision },
    200,
    'PUT',
  )
  const current = link(edited, a.id, 'synonym', b.id)
  assert.equal(current.id, edge.id)
  assert.equal(current.description, '又称')
  await admin.call(edges, { type: 'synonym', from: b.id, to: a.id }, 400)
  await admin.call(path, { revision: edge.revision }, 409, 'DELETE')
  await reopenWorkspace()
  assert.deepEqual(await read(admin), edited)
  const deleted: Ontology = await admin.call(path, { revision: current.revision }, 200, 'DELETE')
  assert.ok(!deleted.edges.some((e) => e.id === current.id))
  await admin.call(edges, { ...ab, from: c.id, to: a.id })
  const last: Ontology = await admin.call(nodes + '/' + c.id, { revision: c.revision }, 200, 'DELETE')
  assert.ok(!last.edges.some((e) => e.source === 'manual'))
  assert.ok(!last.nodes.some((n) => n.id === c.id))
})

test('文档改名保留人工关联，删除或撤回平台知识后重用业务标识不会恢复旧边', async (t) => {
  const { admin, browser, reopenWorkspace } = await environment(t)
  const user = browser(false, 'atlas')
  await enterprise(admin, user, 'atlas')
  await admin.call(platform, { ...article, title: '平台政策', publish: true }, 200, 'PUT')
  await user.call(tenant, article, 200, 'PUT')
  const g = await read(user),
    source = find(g, 'document', '平台政策'),
    target = find(g, 'document', article.title)
  const relation = { from: source.id, to: target.id, type: 'references' }
  await user.call(edges, relation)
  await user.call(tenant, { ...article, title: '更名', publish: true }, 200, 'PUT')
  let current = await read(user)
  assert.equal(find(current, 'document', '更名').id, target.id)
  link(current, source.id, 'references', target.id)
  await user.call(tenant, undefined, 200, 'DELETE')
  await user.call(tenant, article, 200, 'PUT')
  current = await read(user)
  assert.ok(!current.edges.some((e) => e.source === 'manual'))
  const replacement = find(current, 'document', article.title)
  assert.notEqual(replacement.id, target.id)
  await user.call(edges, { ...relation, to: replacement.id })
  await admin.call(platform + '/withdraw', {})
  await admin.call(platform, { ...article, title: '平台政策', publish: true }, 200, 'PUT')
  await reopenWorkspace()
  current = await read(user)
  assert.notEqual(find(current, 'document', '平台政策').id, source.id)
  assert.ok(!current.edges.some((e) => e.source === 'manual'))
  await user.call(edges, relation, 409)
})

test('大批草稿自动图有明确上限，边两端始终存在，手动实体不受自动截断影响', async (t) => {
  const { admin } = await environment(t)
  const documents = Array.from({ length: 100 }, (_, i) => ({
    id: 'kb' + i,
    title: '手册' + i,
    content: '手册',
    keywords: Array.from({ length: 30 }, (_, j) => '词' + i + '-' + j),
  }))
  await admin.call('/knowledge/import', { documents })
  await admin.call(nodes, { name: '大类', type: 'concept' })
  const graph = await read(admin)
  assert.ok(graph.truncated)
  assert.equal(graph.nodes.length, limits.autoNodes + 1)
  assert.ok(graph.edges.length <= limits.autoEdges)
  find(graph, 'concept', '大类')
})

test('旧知识库就地升级，SQLite 拦截额外实体、关系、标签和脏值，删除实体释放容量', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-ontology-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const previous = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  previous.exec(
    'CREATE TABLE articles(id TEXT PRIMARY KEY,draft TEXT,updatedAt INTEGER,live TEXT,publishedAt INTEGER)',
  )
  previous
    .prepare('INSERT INTO articles(id,draft,updatedAt) VALUES(?,?,?)')
    .run('a', JSON.stringify({ id: 'a', ...article }), 1)
  previous.close()
  const local = library(dir, 'tenant')
  t.after(() => local.close())
  const db = local.db
  ontology(
    db,
    seed(false),
    local.catalog,
    () => [],
    () => {},
  )
  assert.match(local.catalog(1)[0].id, /^[0-9a-f]{32}$/)
  const key = (i: number) => i.toString(16).padStart(32, '0')
  const insert = db.prepare(
    "INSERT INTO ontology_nodes(id,type,name,nameKey,description,revision) VALUES(?,?,?,?, '',?)",
  )
  const connect = db.prepare(
    "INSERT INTO ontology_edges(id,type,origin,target,description,revision) VALUES(?,?,?,?, '',?)",
  )
  const create = (i: number) => insert.run(key(i), 'policy', 'C' + i, 'c' + i, key(i))
  assert.throws(() => insert.run('bad', 'policy', 'bad', 'bad', key(0)))
  assert.throws(() => insert.run(key(1), 'document', 'bad', 'bad', key(0)))
  db.exec('BEGIN')
  for (let i = 0; i < limits.nodes; i++) create(i)
  assert.throws(() => create(limits.nodes), /上限/)
  assert.throws(() => connect.run(key(1), 'references', key(1), key(1), key(0)))
  for (let i = 0; i < limits.edges; i++)
    connect.run(key(i), 'references', key(Math.floor(i / 100) + 100), key(i % 100), key(i))
  assert.throws(() => connect.run(key(limits.edges), 'references', key(300), key(2), key(0)), /上限/)
  db.prepare('DELETE FROM ontology_nodes WHERE id=?').run(key(100))
  assert.equal(db.prepare('SELECT count(*) AS n FROM ontology_edges').get()?.n, limits.edges - 100)
  create(limits.nodes)
  const bind = db.prepare(
    "INSERT INTO ontology_case_tags(id,sessionId,messageId,nodeId,author,at) VALUES(?, 'S', ?, ?, 'operator', 1)",
  )
  const addTag = (i: number) =>
    bind.run(key(i), 'M' + Math.floor(i / limits.tagsPerTurn), key(i % limits.tagsPerTurn))
  addTag(0)
  assert.throws(() => bind.run(key(1), 'M0', key(0)), /UNIQUE/)
  for (let i = 1; i < limits.tagsPerTurn; i++) addTag(i)
  assert.throws(() => bind.run(key(limits.tagsPerTurn), 'M0', key(limits.tagsPerTurn)), /上限/)
  for (let i = limits.tagsPerTurn; i < limits.caseTags; i++) addTag(i)
  assert.throws(() => addTag(limits.caseTags), /上限/)
  db.prepare('DELETE FROM ontology_nodes WHERE id=?').run(key(1))
  const removed = Math.ceil((limits.caseTags - 1) / limits.tagsPerTurn)
  assert.equal(db.prepare('SELECT count(*) AS n FROM ontology_case_tags').get()?.n, limits.caseTags - removed)
  bind.run(key(limits.caseTags), 'M0', key(limits.tagsPerTurn))
  db.exec('COMMIT')
})
