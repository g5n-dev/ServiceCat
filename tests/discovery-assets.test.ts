import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { DiscoveryAsset, DiscoveryState } from '../intentDiscovery.ts'
import type { IntentRule } from '../shared.ts'
import { retainedDiscoveryAssets } from '../server/intentDiscovery.ts'
import { credential, environment } from './httpFixture.ts'

const path = '/quality/discovery'
const review = path + '/review'
const replay = path + '/replay'
const day = 86400000
const rule: IntentRule = {
  id: 'invoice.issue',
  name: '开具发票',
  type: 'invoice.create',
  keywords: ['开发票'],
  enabled: true,
  priority: 100,
  risk: 'high',
  capabilityId: 'order.cancel',
  parentId: 'invoice.lookup',
}
const parent: IntentRule = {
  id: 'invoice.lookup',
  name: '发票查询',
  type: 'invoice.read',
  keywords: ['开发票'],
  enabled: true,
  priority: 200,
  risk: 'low',
  capabilityId: 'order.query',
}
async function setup(t: TestContext) {
  const env = await environment(t)
  const { guest, admin } = env
  for (let n = 0; n < 6; n++) {
    const { id } = await guest.call('/sessions', {}, 201)
    await guest.call('/sessions/' + id + '/messages', {
      text: '麻烦帮我开发票 buyer' + n + '@example.invalid',
    })
  }
  const scanned: DiscoveryState = await admin.call(path + '/run', { revision: 0 })
  const group = scanned.last!.groups[0]
  assert.equal(group?.count, 6)
  await admin.call('/rules', parent)
  await admin.call('/rules', rule)
  const read = (): Promise<DiscoveryState> => admin.call(path)
  const assign = (revision: number, ruleId = rule.id): Promise<DiscoveryState> =>
    admin.call(review, { revision, id: group.id, status: 'assigned', ruleId })
  return { env, scanned, group, read, assign }
}

test('归类仅冻结分组指标、引用和规则，当前多意图顺序可回放，绝不启动审批、模型或写库', async (t) => {
  const { env, scanned, group, assign, read } = await setup(t)
  const { admin, store } = env
  const operator = await env.account('operator')
  const saved = await assign(scanned.revision)
  const asset = saved.assets![0]
  assert.deepEqual(asset, {
    revision: saved.revision,
    id: group.id,
    by: 'admin',
    at: saved.reviews[0].at,
    agentId: group.agentId,
    title: group.title,
    keywords: group.keywords,
    rule,
    count: 6,
    sessions: 6,
    samples: group.samples.slice(0, 5),
  })
  assert.equal(asset.samples.length, 5)
  assert.doesNotMatch(JSON.stringify(asset), /buyer|example\.invalid|麻烦帮我/)
  const active = store.state.intentDiscovery!
  assert.notEqual(
    active.assets![0].rule,
    store.state.rules.find((r) => r.id === rule.id),
  )
  assert.notEqual(active.assets![0].keywords, active.last!.groups[0].keywords)
  assert.notEqual(active.assets![0].samples[0], active.last!.groups[0].samples[0])
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const dbVersion = () => db.prepare('PRAGMA data_version').get()?.data_version
  const before = dbVersion()
  const snapshot = structuredClone(store.state)
  const request = { assetRevision: asset.revision }
  const expected = {
    ...request,
    results: asset.samples.map(({ sessionId, messageId }) => ({
      sessionId,
      messageId,
      actual: [parent.type, rule.type],
      matched: true,
    })),
  }
  assert.deepEqual(await operator.call(replay, request), expected)
  assert.deepEqual(await admin.call(replay, request), expected)
  assert.deepEqual(store.state, snapshot)
  assert.equal(dbVersion(), before)
  assert.equal(store.state.tasks.length, 0)
  await env.reopenWorkspace()
  assert.deepEqual(await read(), saved)
  assert.deepEqual(await admin.call(replay, request), expected)
  await admin.call('/rules', { ...rule, type: 'invoice.changed', name: '临时改名' })
  const changed = await admin.call(replay, request)
  assert.deepEqual(changed.results[0].actual, [parent.type, 'invoice.changed'])
  assert.equal(changed.results[0].matched, false)
  await admin.call('/rules/' + rule.id, undefined, 200, 'DELETE')
  await admin.call('/rules', { ...rule, id: 'invoice.replacement' })
  const replaced = await admin.call(replay, request)
  assert.deepEqual(replaced.results[0].actual, expected.results[0].actual)
  assert.equal(replaced.results[0].matched, false)
  await admin.call(path + '/run', { revision: saved.revision })
  await env.reopenWorkspace()
  assert.deepEqual((await read()).assets, [asset])
})

test('重新归类、忽略和撤销保留每次确认版本，写入失败与过期修订不改变任何版本', async (t) => {
  const { env, scanned, group, assign, read } = await setup(t)
  const first = await assign(scanned.revision)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER deny_review BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.discovery.reviewed'
    BEGIN SELECT RAISE(ABORT,'fixture'); END`)
  const body = { revision: first.revision, id: group.id, status: 'assigned', ruleId: parent.id }
  await env.admin.call(review, body, 400)
  db.exec('DROP TRIGGER deny_review')
  assert.deepEqual(await read(), first)
  await env.reopenWorkspace()
  assert.deepEqual(await read(), first)
  const second = await assign(first.revision, parent.id)
  assert.equal(second.assets!.length, 2)
  assert.deepEqual(second.assets![1], { ...first.assets![0], retiredAt: second.assets![0].at })
  assert.deepEqual(second.assets![0].rule, parent)
  assert.equal(second.assets![0].retiredAt, undefined)
  await env.admin.call(review, body, 409)
  assert.deepEqual(await read(), second)
  const ignored: DiscoveryState = await env.admin.call(review, {
    revision: second.revision,
    id: group.id,
    status: 'ignored',
  })
  assert.equal(ignored.assets![0].retiredAt, ignored.reviews[0].at)
  assert.deepEqual(ignored.assets![1], second.assets![1])
  const third = await assign(ignored.revision)
  const pending: DiscoveryState = await env.admin.call(review, {
    revision: third.revision,
    id: group.id,
    status: 'pending',
  })
  assert.deepEqual(pending.reviews, [])
  assert.equal(pending.assets!.length, 3)
  assert.ok(pending.assets!.every((a) => a.retiredAt !== undefined))
  await env.reopenWorkspace()
  assert.deepEqual(await read(), pending)
  assert.ok(
    (await env.admin.call(replay, { assetRevision: first.revision })).results.every(
      (r: { matched: boolean }) => r.matched,
    ),
  )
})

test('回放只接受本租户资产版本，拒绝伪造样本及坐席、客户访问，失效样本返回不可用', async (t) => {
  const { env, scanned, assign } = await setup(t)
  const { admin, guest, browser, account, store } = env
  const saved = await assign(scanned.revision)
  const request = { assetRevision: saved.revision }
  for (const bad of [
    {},
    { assetRevision: 0 },
    { assetRevision: 1.5 },
    { assetRevision: '2' },
    { ...request, text: '注入问题' },
    { ...request, samples: [] },
    { ...request, ruleId: parent.id },
  ])
    await admin.call(replay, bad, 400)
  await admin.call(replay, { assetRevision: saved.revision + 1 }, 404)
  await browser().call(replay, request, 401)
  for (const user of [guest, await account('customer'), await account('agent')]) {
    await user.call(replay, request, 403)
    assert.equal((await user.call('/state')).intentDiscovery, undefined)
  }
  const password = credential()
  await admin.call('/tenants', { slug: 'other', name: '另一店', password }, 201)
  const other = browser(false, 'other')
  await other.call('/auth/login', { name: 'admin', password })
  await other.call(replay, request, 404)
  const refs = saved.assets![0].samples
  const sessions = refs.map((r) => store.getSession(r.sessionId)!)
  const empty = refs.map(({ sessionId, messageId }) => ({
    sessionId,
    messageId,
    actual: null,
    matched: null,
  }))
  const agents = store.state.agents
  store.state.agents = []
  assert.deepEqual((await admin.call(replay, request)).results, empty)
  store.state.agents = agents
  sessions[0].demo = true
  sessions[1].sandbox = true
  sessions[2].simulation = { delayMs: 0, fail: false }
  sessions[3].agentId = 'other'
  sessions[4].messages.find((m) => m.id === refs[4].messageId)!.role = 'assistant'
  assert.deepEqual((await admin.call(replay, request)).results, empty)
  sessions[0].demo = false
  sessions[0].messages = []
  sessions[1].sandbox = false
  sessions[1].messages.find((m) => m.id === refs[1].messageId)!.streaming = true
  store.state.sessions = store.state.sessions.filter((s) => s.id !== refs[2].sessionId)
  assert.deepEqual((await admin.call(replay, request)).results, empty)
})

test('仅保留最新 100 版，按 UTF-8 整体 JSON 字节限制裁剪，超限不截断规则', async (t) => {
  const { env, scanned, assign, read } = await setup(t)
  const first = await assign(scanned.revision)
  const asset = first.assets![0]
  const history = Array.from({ length: 110 }, (_, n): DiscoveryAsset => ({
    ...asset,
    revision: 110 - n,
    at: asset.at - n,
  }))
  assert.deepEqual(retainedDiscoveryAssets(history, 1, asset.at), history.slice(0, 100))
  const bytes = (rows: DiscoveryAsset[]) => Buffer.byteLength(JSON.stringify(rows))
  const max = 256 * 1024
  const padded = { ...asset, title: '' }
  padded.title = 'x'.repeat(max - bytes([padded]))
  const exact = [padded]
  assert.equal(bytes(exact), max)
  assert.equal(retainedDiscoveryAssets(exact, 1, asset.at), exact)
  assert.deepEqual(retainedDiscoveryAssets([{ ...padded, title: padded.title + 'x' }], 1, asset.at), [])
  const huge = { ...rule, keywords: Array.from({ length: 100 }, (_, n) => '中'.repeat(97) + n) }
  await env.admin.call('/rules', huge)
  let saved = first
  for (let n = 0; n < 12; n++) saved = await assign(saved.revision)
  const kept = saved.assets!
  assert.ok(kept.length > 1 && kept.length < 12)
  assert.equal(kept[0].revision, saved.revision)
  assert.ok(bytes(kept) <= max)
  assert.ok(bytes([...kept, kept.at(-1)!]) > max)
  for (const [i, row] of kept.entries()) {
    assert.equal(row.revision, saved.revision - i)
    assert.deepEqual(row.rule, huge)
    assert.equal(row.retiredAt !== undefined, i > 0)
  }
  await env.admin.call(replay, { assetRevision: first.revision }, 404)
  await env.reopenWorkspace()
  assert.deepEqual(await read(), saved)
})

test('下调租户留存时间同事务清理，重置状态后仍按原期限调度，关闭、启动和手动操作均清理过期版本', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { env, scanned, assign, read } = await setup(t)
  try {
    const { admin } = env
    function age(days: number) {
      const current = env.store.state.intentDiscovery!
      current.assets![0].at = Date.now() - days * day
      current.reviews[0].at = current.assets![0].at
    }
    const first = await assign(scanned.revision)
    age(2)
    const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
    t.after(() => db.close())
    db.exec(`CREATE TRIGGER deny_prune BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.settings.saved'
      BEGIN SELECT RAISE(ABORT,'fixture'); END`)
    const before = await read()
    await admin.call('/settings', { retentionDays: 1 }, 400)
    assert.deepEqual(await read(), before)
    db.exec('DROP TRIGGER deny_prune')
    await admin.call('/settings', { retentionDays: 1 })
    const cleaned = await read()
    assert.equal(cleaned.revision, first.revision + 1)
    assert.deepEqual(cleaned.reviews, [])
    assert.deepEqual(cleaned.assets, [])
    assert.equal(cleaned.nextAt, first.nextAt)
    await admin.call(replay, { assetRevision: first.revision }, 404)
    t.mock.timers.tick(20 * 60000)
    const continued = await read()
    assert.equal(continued.last!.at, cleaned.nextAt)
    assert.equal(continued.last!.source, 'scheduled')
    const second = await assign(continued.revision)
    age(2)
    await admin.call(replay, { assetRevision: second.revision }, 404)
    assert.equal((await read()).revision, second.revision)
    t.mock.timers.tick(20 * 60000)
    const expired = await read()
    assert.deepEqual(expired.assets, [])
    assert.equal(expired.revision, second.revision + 1)
    const third = await assign(expired.revision)
    age(2)
    const disabled = await admin.call(path + '/settings', {
      revision: third.revision,
      config: { ...third.config, enabled: false },
    })
    assert.deepEqual(disabled.assets, [])
    const fourth = await assign(disabled.revision)
    age(2)
    await env.reopenWorkspace()
    const rebooted = await read()
    assert.equal(rebooted.revision, fourth.revision + 1)
    assert.deepEqual(rebooted.assets, [])
    assert.equal(rebooted.nextAt, undefined)
    const fifth = await assign(rebooted.revision)
    age(2)
    const manual = await admin.call(path + '/run', { revision: fifth.revision })
    assert.deepEqual(manual.assets, [])
  } finally {
    // Restore real timers before environment teardown. Otherwise the 20-minute
    // synthetic ticks can fire undici keep-alive timers left by the prior test
    // after its sockets have already been closed.
    t.mock.timers.reset()
  }
})
