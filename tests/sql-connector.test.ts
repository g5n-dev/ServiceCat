import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Capability } from '../shared.ts'
import { lookupQuery, sqlExample } from '../sqlLookup.ts'
import { callTool } from '../server/tools.ts'
import { environment, credential } from './httpFixture.ts'

const cap: Capability = {
  id: 'sales.lookup',
  name: '查发货状态',
  kind: 'sql',
  enabled: true,
  risk: 'low',
  description: '',
  source: 'sales',
  query: sqlExample,
  timeoutMs: 5000,
}
function mount(dir: string, message = '订单到达仓库') {
  mkdirSync(join(dir, 'sql'), { recursive: true })
  const db = new DatabaseSync(join(dir, 'sql', 'sales.sqlite'))
  db.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, internal TEXT)')
  db.prepare('INSERT INTO orders VALUES (?,?,?)').run('SC20260519', message, 'internal field')
  db.close()
}
test('SQL 查询只允许有显式字段和绑定条件的只读查询', () => {
  const query = lookupQuery(
    'select id, status as message from orders where id=:orderId AND store=:shop order by created desc limit 5;',
  )
  assert.deepEqual(query.params, ['orderId', 'shop'])
  assert.equal(
    query.sql,
    'SELECT "id", "status" AS "message" FROM "orders" WHERE "id" = :orderId AND "store" = :shop ORDER BY "created" DESC LIMIT 5',
  )
  for (const value of [
    'DELETE FROM orders WHERE id=:x',
    'SELECT * FROM orders WHERE id=:x',
    'SELECT id FROM orders',
    'SELECT id FROM sqlite_master WHERE id=:x',
    "SELECT id FROM orders WHERE id='{{orderId}}'",
    'SELECT id FROM orders WHERE id=?',
    'SELECT id FROM orders WHERE id=:x OR 1=1',
    sqlExample + '; DROP TABLE orders',
    sqlExample.replace('LIMIT 1', 'LIMIT 101'),
    sqlExample.replace('LIMIT 1', '-- comment'),
    sqlExample.replace('status', 'hex(randomblob(500))'),
  ])
    assert.throws(() => lookupQuery(value), /SELECT/)
})
test('SQL 草稿、参数化试调、匿名越权、沙盒隔离和同名租户数据源', async (t) => {
  const { dir, admin, guest, account, browser } = await environment(t)
  mount(dir)
  symlinkSync(join(dir, 'studio.sqlite'), join(dir, 'sql', 'alias.sqlite'))
  const input = { orderId: 'SC20260519' }
  const testDraft = (changes: Partial<Capability>, status = 200, values: Record<string, unknown> = input) =>
    admin.call(
      '/capabilities/test',
      { capability: { ...cap, ...changes }, input: values, confirm: false },
      status,
    )
  const operator = await account('operator')
  for (const user of [guest, operator]) {
    await user.call('/sql/sources', undefined, 403)
    await user.call('/capabilities/test', { capability: cap, input, confirm: true }, 403)
  }
  assert.deepEqual((await admin.call('/sql/sources')).sources, ['sales'])
  assert.deepEqual((await testDraft({})).result, {
    message: '订单到达仓库',
    rows: [{ message: '订单到达仓库' }],
  })
  assert.deepEqual((await testDraft({}, 200, { orderId: "x' OR '1'='1" })).result.rows, [])
  const mapped = await testDraft({
    query: 'select status from orders where id=:key',
    body: '{"key":"{{orderId}}"}',
    replyPath: 'rows.0.status',
    schema: '{"type":"object","required":["key"]}',
  })
  assert.equal(mapped.result.message, '订单到达仓库')
  assert.equal(mapped.result.raw.rows[0].status, '订单到达仓库')
  for (const bad of [
    { source: 'alias' },
    { source: '../studio' },
    { secret: 'no' },
    { query: 'DROP TABLE orders' },
    { risk: 'high' as const },
    { url: 'https://example.org' },
  ])
    await testDraft(bad, 400)
  await testDraft({}, 400, {})
  assert.match(
    (await testDraft({ query: 'select nonsense from orders where id=:orderId' }, 400)).error,
    /SQL 查询失败/,
  )
  assert.ok(!(await admin.call('/state')).capabilities.some((c: Capability) => c.id === cap.id))
  const password = credential()
  const slug = 'alt'
  await admin.call('/tenants', { slug, name: '另一个工作区', password }, 201)
  const second = browser(false, slug)
  await second.call('/auth/login', { name: 'admin', password })
  const draft = { capability: cap, input, confirm: false }
  await second.call('/capabilities/test', draft, 400)
  const simulated = await second.call('/capabilities/test', {
    ...draft,
    sandbox: { tools: { [cap.id]: { kind: 'success', result: { message: '模拟查询' } } } },
  })
  assert.equal(simulated.result.message, '模拟查询')
  mount(join(dir, 'tenants', slug), '独立结果')
  assert.equal((await second.call('/capabilities/test', draft)).result.message, '独立结果')
  await assert.rejects(
    callTool(cap, input, 'trial', '', AbortSignal.abort(), undefined, { sqlDir: join(dir, 'sql') }),
    /abort/i,
  )
})
test('SQL 复用授权和调度，重启后只把选定的回复发送到客户对话', async (t) => {
  const env = await environment(t)
  const { admin, dir, guest, account, store } = env
  mount(dir)
  const operator = await account('operator')
  await admin.call('/capabilities', cap)
  const view = (await operator.call('/state')).capabilities.find((c: Capability) => c.id === cap.id)
  assert.equal(view.source, undefined)
  assert.equal(view.query, undefined)
  const agent = store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap.id] })
  const rule = store.state.rules.find((r) => r.type === 'order.query')!
  await admin.call('/rules', { ...rule, capabilityId: cap.id })
  await env.reopenWorkspace()
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查询订单 SC20260519' })
  const task = env.store.state.tasks.find((job) => job.sessionId === id)!
  assert.equal(task.capabilityId, cap.id)
  assert.equal(task.status, 'completed')
  assert.equal(task.safe, true)
  assert.deepEqual(task.result, { message: '订单到达仓库', rows: [{ message: '订单到达仓库' }] })
  assert.match(env.store.getSession(id)!.messages.at(-1)!.text, /订单到达仓库/)
})
test('HTTP 和沙盒共用回复映射，缺失字段不回退至未选择的内容', async (t) => {
  const { admin } = await environment(t)
  let count = 0
  const raw = { message: '不直接展示', data: [{ status: '出库' }] }
  const peer = createServer((_req, res) => {
    count++
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(raw))
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => {
    peer.closeAllConnections()
    peer.close()
  })
  const address = peer.address()
  assert.ok(address && typeof address !== 'string')
  const capability = {
    ...cap,
    kind: 'http',
    source: undefined,
    query: undefined,
    method: 'GET',
    url: 'http://127.0.0.1:' + address.port,
    replyPath: 'data.0.status',
  }
  const draft = { capability, input: {}, confirm: false }
  const expected = { raw, message: '出库' }
  assert.deepEqual((await admin.call('/capabilities/test', draft)).result, expected)
  const sandbox = { tools: { [cap.id]: { kind: 'success', result: raw } } }
  assert.deepEqual((await admin.call('/capabilities/test', { ...draft, sandbox })).result, expected)
  const missing = await admin.call('/capabilities/test', {
    ...draft,
    sandbox,
    capability: { ...capability, replyPath: 'no.such.key' },
  })
  assert.ok(missing.result.mappingError)
  assert.equal(missing.result.message, undefined)
  assert.equal(count, 1)
})
