import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultDiscovery, type DiscoveryState } from '../intentDiscovery.ts'
import type { IntentRule } from '../shared.ts'
import { discoverIntents } from '../server/discoverIntents.ts'
import { credential, environment } from './httpFixture.ts'

const path = '/quality/discovery'
const assign = path + '/review'
const stale = { error: '分组依据已变化，请重新扫描后核对' }
const rule: IntentRule = {
  id: 'invoice.create',
  type: 'invoice.create',
  name: '发票开具',
  keywords: ['开具发票'],
  enabled: false,
  priority: 90,
  risk: 'low',
  capabilityId: '',
}
type Env = Awaited<ReturnType<typeof environment>>
type Origin = { sessionId: string; messageId: string }

async function requests(env: Env, n = 6) {
  const refs: Origin[] = []
  for (let i = 0; i < n; i++) {
    const { id } = await env.guest.call('/sessions', {}, 201)
    await env.guest.call('/sessions/' + id + '/messages', { text: '怎么开发票' })
    const message = env.store.getSession(id)!.messages.find((m) => m.role === 'user')!
    refs.push({ sessionId: id, messageId: message.id })
  }
  return refs
}
const mark = (env: Env, ref: Origin) =>
  env.admin.call(
    '/badcases',
    { ...ref, cause: 'intent', expected: 'order.query', owner: '', status: 'open', notes: '', outcome: '' },
    201,
  )
const scan = (env: Env, revision = 0): Promise<DiscoveryState> => env.admin.call(path + '/run', { revision })
const key = (data: DiscoveryState) => ({ revision: data.revision, id: data.last!.groups[0].id })
const assignment = (data: DiscoveryState, ruleId = 'order.query') => ({
  ...key(data),
  status: 'assigned',
  ruleId,
})
async function rejectStale(env: Env, data: DiscoveryState) {
  const { admin } = env
  const previous = await admin.call('/state')
  assert.deepEqual(await admin.call(assign, assignment(data), 409), stale)
  assert.deepEqual(await admin.call(assign, { ...key(data), status: 'ignored' }, 409), stale)
  assert.deepEqual(await admin.call('/rules', { ...rule, discovery: key(data) }, 409), stale)
  const current = await admin.call('/state')
  assert.deepEqual(current.rules, previous.rules)
  assert.deepEqual(current.intentDiscovery, previous.intentDiscovery)
  assert.deepEqual(current.events, previous.events)
}

test('修改前五条外的纠错期望，展示样本和计数不变也要拒绝旧归类、忽略及规则保存', async (t) => {
  const env = await environment(t)
  const refs = await requests(env)
  const first = await scan(env)
  const visible = first.last!.groups[0].samples
  const extra = refs.find((r) => !visible.some((s) => s.sessionId === r.sessionId))!
  assert.ok(extra)
  for (const { sessionId, messageId } of visible.slice(0, 2)) await mark(env, { sessionId, messageId })
  const issue = await mark(env, extra)
  const data = await scan(env, first.revision)
  const group = data.last!.groups[0]
  assert.match(group.evidence!, /^[a-f0-9]{64}$/)
  assert.equal(group.corrected, 3)
  assert.equal(group.ruleId, 'order.query')
  const revised = await env.admin.call('/badcases/' + issue.id, {
    updatedAt: issue.updatedAt,
    expected: 'logistics.query',
  })
  await rejectStale(env, data)
  const refreshed = await scan(env, data.revision)
  const after = refreshed.last!.groups[0]
  assert.deepEqual(after.samples, group.samples)
  assert.equal(after.ruleId, group.ruleId)
  assert.equal(after.corrected, group.corrected)
  assert.notEqual(after.evidence, group.evidence)
  await env.admin.call('/badcases/' + issue.id, { updatedAt: revised.updatedAt, cause: 'knowledge' })
  await rejectStale(env, refreshed)
  const current = await scan(env, refreshed.revision)
  const saved: DiscoveryState = await env.admin.call(assign, assignment(current))
  const asset = saved.assets![0]
  assert.ok(asset.corrections)
  assert.deepEqual(asset.corrections, current.last!.groups[0].corrections)
  assert.notEqual(
    env.store.state.intentDiscovery!.assets![0].corrections,
    env.store.state.intentDiscovery!.last!.groups[0].corrections,
  )
  assert.ok(!('evidence' in asset))
  await env.reopenWorkspace()
  assert.deepEqual((await env.admin.call(path)).assets, [asset])
})

test('从发现保存规则严格校验来源、角色和版本，依据原配置和扫描时点核对，不把来源混入规则', async (t) => {
  const env = await environment(t)
  const { admin, guest, browser } = env
  const operator = await env.account('operator')
  await requests(env, 3)
  const first = await scan(env)
  const data: DiscoveryState = await admin.call(path + '/settings', {
    revision: first.revision,
    config: { ...defaultDiscovery, enabled: false, minCount: 100 },
  })
  const origin = key(data)
  for (const invalid of [
    null,
    {},
    false,
    [],
    { ...origin, revision: '1' },
    { ...origin, id: '' },
    { ...origin, force: true },
  ]) {
    await admin.call('/rules', { ...rule, discovery: invalid }, 400)
  }
  const body = { ...rule, discovery: origin }
  await admin.call(assign, { ...origin, id: 'missing', status: 'ignored' }, 400)
  await guest.call('/rules', body, 403)
  await (await env.account('agent')).call('/rules', body, 403)
  const password = credential()
  await admin.call('/tenants', { slug: 'guard', name: '另一空间', password }, 201)
  const other = browser(false, 'guard')
  await other.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await other.call('/rules', body, 409), stale)
  await rejectStale(env, first)
  // Neither a later message nor a new lexical suggestion changes the old
  // observation window. Saving the rule alone must not assign the group.
  await requests(env, 1)
  await operator.call('/rules', { ...body, enabled: true })
  assert.deepEqual(
    env.store.state.rules.find((r) => r.id === rule.id),
    { ...rule, enabled: true },
  )
  assert.deepEqual(await admin.call(path), data)
  const saved = await operator.call(assign, assignment(data, rule.id))
  assert.equal(saved.assets[0].count, 3)
  assert.equal(saved.assets[0].rule.id, rule.id)
  await rejectStale(env, data)
  await admin.call('/rules', rule)
  assert.deepEqual(
    env.store.state.rules.find((r) => r.id === rule.id),
    rule,
  )
})

test('旧版暂停报告保留统计与归档，但未经核实的建议不再展示，必须重新扫描方可归类或建规则', async (t) => {
  const env = await environment(t)
  await requests(env, 3)
  await env.admin.call(path + '/settings', { revision: 0, config: { ...defaultDiscovery, enabled: false } })
  const data = await scan(env, 1)
  const saved: DiscoveryState = await env.admin.call(assign, assignment(data))
  const legacy = env.store.state.intentDiscovery!.last!.groups[0]
  delete legacy.evidence
  legacy.ruleId = 'order.query'
  await env.reopenWorkspace()
  const restored: DiscoveryState = await env.admin.call(path)
  assert.equal(restored.last!.groups[0].ruleId, undefined)
  assert.equal(restored.last!.at, data.last!.at)
  assert.deepEqual(restored.last!.groups[0].samples, data.last!.groups[0].samples)
  assert.deepEqual(restored.assets, saved.assets)
  assert.deepEqual(restored.reviews, saved.reviews)
  await rejectStale(env, restored)
  const historical = await env.admin.call(path + '/replay', { assetRevision: saved.revision })
  assert.ok(historical.results[0].actual)
  const reset = await env.admin.call(assign, { ...key(restored), status: 'pending' })
  assert.equal(reset.reviews.length, 0)
  assert.ok(reset.assets[0].retiredAt)
  await rejectStale(env, reset)
  const fresh = await scan(env, reset.revision)
  await env.admin.call('/rules', { ...rule, discovery: key(fresh) })
  await env.admin.call(assign, assignment(fresh, rule.id))
})

test('回放和归类排除持久化的打断及附和标记，同时兼容仅由旧事件记录的失效样本', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  await requests(env, 6)
  const data = await scan(env)
  const saved: DiscoveryState = await admin.call(assign, assignment(data))
  const samples = saved.assets![0].samples
  const replay = () => admin.call(path + '/replay', { assetRevision: saved.revision })
  const input = (ref: Origin) =>
    store.getSession(ref.sessionId)!.messages.find((m) => m.id === ref.messageId)!
  input(samples[0]).caseInfo = { interrupted: true }
  input(samples[1]).caseInfo = { backchannel: true }
  store.emit('runtime.interrupted', samples[2].sessionId, { turnId: samples[2].messageId, generation: false })
  store.save(true)
  const first = await replay()
  assert.equal(first.results[0].actual, null)
  assert.equal(first.results[1].actual, null)
  assert.ok(first.results[2].actual)
  await rejectStale(env, saved)
  store.emit('runtime.interrupted', samples[2].sessionId, { turnId: samples[2].messageId, generation: true })
  store.emit('runtime.recovered', samples[3].sessionId, { turnId: samples[3].messageId, generation: true })
  store.emit('interaction.backchannel', samples[4].sessionId, { messageId: samples[4].messageId })
  store.save()
  await env.reopenWorkspace()
  assert.deepEqual(
    (await replay()).results,
    samples.map(({ sessionId, messageId }) => ({ sessionId, messageId, actual: null, matched: null })),
  )
  await rejectStale(env, saved)
  const fresh = await scan(env, saved.revision)
  assert.equal(fresh.last!.scanned, 1)
  assert.equal(fresh.last!.groups.length, 0)
  assert.deepEqual(fresh.assets, saved.assets)
})

test('目标已处理后即使不再出现在前四十条，也能核准原分组并重新归类', async (t) => {
  const env = await environment(t)
  const refs = await requests(env, 3)
  const { admin, store } = env
  // Clone real unknown turns, changing only their identities and topics.
  for (let i = 0; i < 42; i++)
    for (const ref of refs) {
      const s = structuredClone(store.getSession(ref.sessionId)!)
      s.id += '-' + i
      s.messages.find((m) => m.id === ref.messageId)!.text =
        '激活星光' + String.fromCharCode(0x6100 + i) + '徽章'
      store.state.sessions.push(s)
    }
  const data = await scan(env)
  assert.equal(data.last!.groups.length, 40)
  const saved: DiscoveryState = await admin.call(assign, assignment(data))
  const withoutFocus = discoverIntents(store.state, data.last!.config, data.last!.at)
  assert.ok(!withoutFocus.groups.some((g) => g.id === key(saved).id))
  const reassigned: DiscoveryState = await admin.call(assign, assignment(saved, 'logistics.query'))
  assert.equal(reassigned.assets![0].rule.id, 'logistics.query')
  assert.ok(reassigned.assets![1].retiredAt)
})
