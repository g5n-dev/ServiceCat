import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

const graph = '/knowledge/ontology'
const nodes = graph + '/nodes'
const base = { name: '企业订单', type: 'concept', description: '商城结算时生成的交易编号' }
const order = { kind: 'order', prefix: 'sc_1-', digits: 8 }
function find(result: Ontology) {
  const node = result.nodes.find((n) => n.source === 'manual' && n.name === base.name)
  assert.ok(node?.revision)
  return node
}

test('标识规则 · 旧库升级保留节点与关联，变更刷新图谱时钟，旧客户端保存不会清空规则', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const node = find(await admin.call(nodes, base))
  const before: Ontology = await admin.call(nodes, { name: '商城', type: 'organization' })
  const target = before.nodes.find((n) => n.name === '商城')!
  const linked: Ontology = await admin.call(graph + '/edges', {
    from: node.id,
    type: 'related',
    to: target.id,
  })
  const db = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  t.after(() => db.close())
  // Recreate the pre-identifier schema, including its existing edge and clock.
  db.exec('ALTER TABLE ontology_nodes DROP COLUMN identifier')
  await reopenWorkspace()
  assert.deepEqual(await admin.call(graph), linked)
  const clock = db.prepare('SELECT seq FROM knowledge_graph_clock WHERE id=1')
  const version = () => Number(clock.get()!.seq)
  const initial = version()
  const route = nodes + '/' + node.id
  const changed = find(
    await admin.call(route, { ...base, identifier: order, revision: node.revision }, 200, 'PUT'),
  )
  assert.deepEqual(changed.identifier, { ...order, prefix: 'SC_1-' })
  assert.equal(changed.description, base.description)
  assert.equal(changed.id, node.id)
  assert.notEqual(changed.revision, node.revision)
  assert.equal(version(), initial + 1)
  await admin.call(route, { ...base, identifier: null, revision: node.revision }, 409, 'PUT')
  await admin.call(route, { revision: node.revision }, 409, 'DELETE')
  assert.equal(version(), initial + 1)
  const legacy = find(await admin.call(route, { ...base, revision: changed.revision }, 200, 'PUT'))
  assert.deepEqual(legacy.identifier, changed.identifier)
  const product = { kind: 'product', prefix: 'X' + '1'.repeat(15), digits: 16 }
  const saved = find(
    await admin.call(route, { ...base, identifier: product, revision: legacy.revision }, 200, 'PUT'),
  )
  await reopenWorkspace()
  assert.deepEqual(find(await admin.call(graph)).identifier, product)
  const cleared = find(
    await admin.call(route, { ...base, identifier: null, revision: saved.revision }, 200, 'PUT'),
  )
  assert.equal('identifier' in cleared, false)
  assert.equal(version(), initial + 4)
  assert.equal(db.prepare('SELECT identifier FROM ontology_nodes WHERE id=?').get(node.id)?.identifier, null)
})

test('标识规则 · 只接受字面 ASCII 前缀、明确类别和整数位数，拒绝不完整或自定义表达式', async (t) => {
  const { admin } = await environment(t)
  for (const identifier of [
    {},
    { prefix: 'x', digits: 3 },
    { ...order, kind: 'user' },
    { ...order, pattern: '.*' },
    'SC',
    ...['', '3AB', '_ab', '-ab', 'A B', 'abc*', 'A\n', 'ＡＢＣ', 'Aß', ' ab', 'x'.repeat(17)].map(
      (prefix) => ({ ...order, prefix }),
    ),
    ...[0, 17, 2.5, '8', true, null].map((digits) => ({ ...order, digits })),
  ])
    await admin.call(nodes, { ...base, identifier }, 400)
  const created = find(
    await admin.call(nodes, { ...base, identifier: { kind: 'product', prefix: 'x', digits: 1 } }),
  )
  assert.deepEqual(created.identifier, { kind: 'product', prefix: 'X', digits: 1 })
  await admin.call(
    nodes + '/' + created.id,
    { ...base, identifier: { ...order, digits: -1 }, revision: created.revision },
    400,
    'PUT',
  )
  assert.deepEqual(find(await admin.call(graph)), created)
})

test('标识规则 · 运营可管理本租户规则，同名节点不能跨租户读取或替换', async (t) => {
  const { admin, account, guest, browser } = await environment(t)
  const operator = await account('operator')
  const other = browser(false, 'identifiers')
  const password = credential()
  await admin.call('/tenants', { slug: 'identifiers', name: '独立企业', password }, 201)
  await other.call('/auth/login', { name: 'admin', password })
  const mine = find(await operator.call(nodes, { ...base, identifier: order }))
  const theirs = find(await other.call(nodes, { ...base, identifier: { ...order, prefix: 'PRIVATE' } }))
  assert.notEqual(mine.id, theirs.id)
  await other.call(nodes + '/' + mine.id, { ...base, identifier: null, revision: mine.revision }, 409, 'PUT')
  for (const user of [guest, await account('agent')]) {
    await user.call(graph, undefined, 403)
    await user.call(nodes, { ...base, identifier: order }, 403)
  }
  assert.deepEqual(find(await admin.call(graph)), mine)
  assert.deepEqual(find(await other.call(graph)), theirs)
})
