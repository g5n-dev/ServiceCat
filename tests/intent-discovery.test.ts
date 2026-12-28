import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { defaultDiscovery, type DiscoveryState } from '../intentDiscovery.ts'
import { intentDiscovery } from '../server/intentDiscovery.ts'
import { openStore } from '../server/store.ts'
import { credential, environment } from './httpFixture.ts'
import { examples, interval, path, read, run, settings } from './intentDiscoveryFixture.ts'

const review = path + '/review'

test('旧工作区首次启动只在内存初始化，不重写既有会话，正常关闭后保留期限', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-discovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const legacy = openStore(dir, false)
  legacy.startSession({
    id: 's',
    agentId: 'mia',
    messages: [],
    intents: [],
    channel: 'chat',
    status: 'active',
    name: '旧会话',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  legacy.close()
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const version = () => db.prepare('PRAGMA data_version').get()?.data_version
  const before = version()
  const discovery = intentDiscovery(store)
  const initial = store.state.intentDiscovery!
  try {
    assert.equal(initial.revision, 0)
    assert.ok(initial.nextAt)
    assert.equal(version(), before)
    assert.equal(store.state.sessions.length, 1)
  } finally {
    discovery.close()
    store.close()
  }
  const doc = db.prepare('SELECT body FROM workspace WHERE id=1').get()!
  assert.deepEqual(JSON.parse(String(doc.body)).intentDiscovery, initial)
})

test('暂停扫描的旧报告重启后移除裸对象建议，保留已确认归类和已保存规则', async (t) => {
  const env = await environment(t)
  await examples(env)
  await env.admin.call(settings, { revision: 0, config: { ...defaultDiscovery, enabled: false } })
  const scanned: DiscoveryState = await env.admin.call(run, { revision: 1 })
  const id = scanned.last!.groups[0].id
  const assigned: DiscoveryState = await env.admin.call(review, {
    revision: 2,
    id,
    status: 'assigned',
    ruleId: 'order.query',
  })
  const group = env.store.state.intentDiscovery!.last!.groups[0]
  group.keywords = ['开具发票', '开发票', '开票', '发票']
  group.ruleId = 'order.query'
  const rules = (await env.admin.call('/state')).rules
  await env.reopenWorkspace()
  const restored = await read(env)
  assert.deepEqual(restored.last?.groups[0].keywords, ['开具发票', '开发票', '开票'])
  assert.equal(restored.last?.groups[0].ruleId, undefined)
  assert.equal(restored.last?.at, assigned.last?.at)
  assert.deepEqual(restored.reviews, assigned.reviews)
  assert.equal(restored.nextAt, undefined)
  assert.deepEqual((await env.admin.call('/state')).rules, rules)
})

test('用发现的关键词绑定测试写操作，其他动作与否定句不创建审批，不撤销另一项待办', async (t) => {
  const env = await environment(t)
  const { guest, admin, store } = env
  await examples(env)
  const scanned: DiscoveryState = await admin.call(run, { revision: 0 })
  // The local fixture has no invoicing backend. Bind a built-in approval-only
  // write as a sentinel and never approve it.
  await admin.call('/rules', {
    id: 'invoice.create',
    name: '开具发票',
    type: 'invoice.create',
    enabled: true,
    priority: 50,
    risk: 'high',
    capabilityId: 'order.cancel',
    keywords: scanned.last!.groups[0].keywords,
  })
  const { id } = await guest.call('/sessions', {}, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('申请退款 SC20260518')
  const [pending] = store.state.tasks
  assert.equal(pending.capabilityId, 'order.refund')
  for (const text of ['发票怎么下载 SC20260518', '不要开票 SC20260518', '不要帮我开发票 SC20260518']) {
    await send(text)
    assert.deepEqual(
      store.state.tasks.map((task) => [task.id, task.status]),
      [[pending.id, 'waiting_approval']],
    )
  }
  await send('发票怎么开 SC20260518')
  const created = store.state.tasks.filter((task) => task.capabilityId === 'order.cancel')
  assert.deepEqual(
    created.map((task) => [task.status, task.attempts]),
    [['waiting_approval', 0]],
  )
})

test('默认二十分钟扫描，管理员和运营可配置，客户、坐席及其他租户无法读取或更改', async (t) => {
  const env = await environment(t)
  const { admin, guest, account, browser } = env
  const op = await account('operator')
  const initial = await read(env)
  assert.deepEqual(initial.config, defaultDiscovery)
  assert.equal(initial.revision, 0)
  assert.deepEqual(initial.reviews, [])
  assert.ok(initial.nextAt! > Date.now() && initial.nextAt! <= Date.now() + interval)
  assert.deepEqual((await op.call('/state')).intentDiscovery, initial)
  await browser().call(path, undefined, 401)
  for (const actor of [guest, await account('agent'), await account('customer')]) {
    assert.equal((await actor.call('/state')).intentDiscovery, undefined)
    await actor.call(path, undefined, 403)
    await actor.call(settings, { revision: 0, config: defaultDiscovery }, 403)
    await actor.call(run, { revision: 0 }, 403)
    await actor.call(review, { revision: 0, id: 'test', status: 'pending' }, 403)
  }
  for (const invalid of [
    { enabled: 1 },
    { intervalMinutes: 0 },
    { intervalMinutes: 10081 },
    { intervalMinutes: 1.5 },
    { lookbackDays: 0 },
    { lookbackDays: 31 },
    { minCount: 1 },
    { minCount: 101 },
    { minSessions: 0 },
    { minSessions: 101 },
    { lowConfidence: 0 },
    { lowConfidence: 101 },
    { includeLowConfidence: 'yes' },
    { apply: true },
  ])
    await op.call(settings, { revision: 0, config: { ...defaultDiscovery, ...invalid } }, 400)
  await op.call(run, { revision: 0, force: true }, 400)
  assert.deepEqual(await read(env), initial)
  const config = {
    ...defaultDiscovery,
    enabled: false,
    intervalMinutes: 10080,
    lookbackDays: 30,
    minCount: 100,
    minSessions: 100,
    lowConfidence: 100,
  }
  const saved = await op.call(settings, { revision: 0, config })
  assert.deepEqual(saved, { revision: 1, config, reviews: [] })
  await admin.call(settings, { revision: 0, config: defaultDiscovery }, 409)
  await admin.call(run, { revision: 0 }, 409)
  await admin.call(review, { revision: 0, id: 'test', status: 'pending' }, 409)
  const password = credential()
  await admin.call('/tenants', { slug: 'south', name: '独立小店', password }, 201)
  const other = browser(false, 'south')
  await other.call('/auth/login', { name: 'admin', password })
  assert.deepEqual((await other.call(path)).config, defaultDiscovery)
  await other.call(run, { revision: 0 })
  assert.deepEqual(await read(env), saved)
  await env.reopenWorkspace()
  assert.deepEqual(await read(env), saved)
  assert.equal((await other.call(path)).last.source, 'manual')
})

test('真实未命中会话经手动扫描、SSE、忽略、指派和撤回，规则及生产路由不被改写', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  const op = await env.account('operator')
  await examples(env)
  const rules = structuredClone(store.state.rules)
  const policy = structuredClone(store.state.policy)
  const stream = await op.events()
  let result: DiscoveryState
  try {
    const snapshot = await stream.read()
    assert.equal(snapshot.data.intentDiscovery.revision, 0)
    result = await admin.call(run, { revision: 0 })
    let patch = await stream.read()
    while (!patch.data.intentDiscovery) patch = await stream.read()
    assert.equal(patch.type, 'patch')
    assert.deepEqual(patch.data.intentDiscovery, result)
  } finally {
    await stream.cancel()
  }
  assert.equal(result.last?.source, 'manual')
  assert.deepEqual(result.last?.config, defaultDiscovery)
  assert.equal(result.last?.scanned, 3)
  const group = result.last?.groups[0]
  assert.ok(group)
  assert.equal(group.count, 3)
  assert.equal(group.sessions, 2)
  const { id } = group
  const ruleId = rules[0].id
  const revision = result.revision
  assert.equal(revision, 1)
  for (const patch of [
    { id: 'missing', status: 'ignored' },
    { id, status: 'assigned' },
    { id, status: 'assigned', ruleId: 'missing' },
    { id, status: 'pending', ruleId },
    { id, status: 'ignored', ruleId },
    { id, status: 'publish' },
    { id, status: 'ignored', by: 'admin' },
  ])
    await op.call(review, { revision, ...patch }, 400)
  assert.deepEqual(await read(env), result)
  const ignored: DiscoveryState = await op.call(review, { id, status: 'ignored', revision })
  assert.deepEqual(ignored.reviews, [{ id, status: 'ignored', by: 'operator', at: ignored.reviews[0].at }])
  await admin.call(review, { id, status: 'pending', revision }, 409)
  const assigned: DiscoveryState = await admin.call(review, {
    id,
    status: 'assigned',
    ruleId,
    revision: ignored.revision,
  })
  assert.deepEqual(assigned.reviews, [
    { id, status: 'assigned', ruleId, by: 'admin', at: assigned.reviews[0].at },
  ])
  const newer: DiscoveryState = await op.call(run, { revision: assigned.revision })
  assert.deepEqual(newer.reviews, assigned.reviews)
  assert.deepEqual(store.state.rules, rules)
  assert.deepEqual(store.state.policy, policy)
  assert.ok(
    !JSON.stringify(store.state.events.filter((e) => e.type.startsWith('config.discovery'))).includes('发票'),
  )
  await env.reopenWorkspace()
  assert.deepEqual(await read(env), newer)
  const pending = await op.call(review, { id, status: 'pending', revision: newer.revision })
  assert.deepEqual(pending.reviews, [])
  assert.deepEqual((await admin.call('/state')).rules, rules)
})

test('只保留最近 200 条分组处置，清理过期或已无关联规则的记录，配置历史与上次结果分离', async (t) => {
  const env = await environment(t)
  await examples(env)
  const result: DiscoveryState = await env.admin.call(run, { revision: 0 })
  const id = result.last!.groups[0].id
  const now = Date.now()
  env.store.state.intentDiscovery!.reviews = Array.from({ length: 200 }, (_, index) => ({
    id: 'older-' + index,
    at: now - 100 - index,
    by: 'operator',
    status: 'ignored',
  }))
  const newest: DiscoveryState = await env.admin.call(review, { id, status: 'ignored', revision: 1 })
  assert.equal(newest.reviews.length, 200)
  assert.equal(newest.reviews[0].id, id)
  assert.equal(newest.reviews.at(-1)?.id, 'older-198')
  const rows = env.store.state.intentDiscovery!.reviews
  rows[1].at = now - (env.store.state.settings.retentionDays + 1) * 86400000
  rows[2] = { ...rows[2], status: 'assigned', ruleId: 'removed' }
  const config = { ...defaultDiscovery, minCount: 4 }
  const saved: DiscoveryState = await env.admin.call(settings, { config, revision: 2 })
  assert.equal(saved.reviews.length, 198)
  assert.ok(!saved.reviews.some((r) => r.id === 'older-0' || r.id === 'older-1'))
  assert.deepEqual(saved.last, result.last)
  assert.deepEqual(saved.config, config)
  const latest: DiscoveryState = await env.admin.call(run, { revision: 3 })
  assert.deepEqual(latest.last?.groups, [])
  assert.deepEqual(latest.last?.config, config)
  await env.admin.call(review, { revision: 4, id, status: 'pending' }, 400)
  await env.reopenWorkspace()
  assert.deepEqual(await read(env), latest)
  const disabled = await env.admin.call(settings, {
    revision: latest.revision,
    config: { ...config, enabled: false },
  })
  env.store.state.intentDiscovery!.reviews[0].at = 0
  await env.reopenWorkspace()
  const cleaned = await read(env)
  assert.equal(cleaned.revision, disabled.revision + 1)
  assert.deepEqual(cleaned.reviews, disabled.reviews.slice(1))
  assert.deepEqual(cleaned.last, disabled.last)
  assert.equal(cleaned.nextAt, undefined)
})
