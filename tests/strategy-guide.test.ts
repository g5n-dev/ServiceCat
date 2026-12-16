import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { State } from '../shared.ts'
import { defaultReleaseConfig } from '../release.ts'
import { defaultStrategyGuide, guideTracks, optionalSteps, type StrategyGuide } from '../strategyGuide.ts'
import { credential, environment } from './httpFixture.ts'

const route = '/quality/release/guide'
const audit = 'config.strategyGuide.saved'
const draft: StrategyGuide = { version: 0, hidden: { policy: ['invoke'], phrases: ['train', 'observe'] } }

test('管理员配置流程指引，运营实时可读，坐席与访客不接收配置，旧版本不能覆盖', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  for (const actor of [operator, guest, agent]) await actor.call(route, draft, 403)
  const stream = await operator.events()
  const expected = { ...draft, version: 1 }
  try {
    const snapshot = await stream.read()
    assert.deepEqual(snapshot.data.strategyGuide ?? defaultStrategyGuide, defaultStrategyGuide)
    assert.deepEqual(await admin.call(route, draft), expected)
    const patch = await stream.read()
    assert.deepEqual(patch.data.strategyGuide, expected)
  } finally {
    await stream.cancel()
  }
  for (const actor of [guest, agent]) assert.equal((await actor.call('/state')).strategyGuide, undefined)
  await reopenWorkspace()
  const stale = await admin.call(route, defaultStrategyGuide, 409)
  assert.match(stale.error, /流程指引已更新/)
  const read: State = await operator.call('/state')
  assert.deepEqual(read.strategyGuide, expected)
  assert.deepEqual(
    read.events.filter((e) => e.type === audit).map((e) => e.data),
    [{ operator: 'admin', version: 1 }],
  )
  const reset = await admin.call(route, { version: 1, hidden: {} })
  assert.deepEqual(reset, { version: 2, hidden: {} })
  assert.deepEqual((await operator.call('/state')).strategyGuide, reset)
})

test('仅接受已知路线和不重复的可选步骤，严格校验整份输入，拒绝隐藏必经步骤', async (t) => {
  const { admin, store } = await environment(t)
  for (const invalid of [
    {},
    { version: 0 },
    { hidden: {} },
    { ...draft, version: -1 },
    { ...draft, version: 0.5 },
    { ...draft, version: '0' },
    { ...draft, enabled: false },
    ...[
      null,
      [],
      { typo: [] },
      { constructor: [] },
      { ['__proto__']: [] },
      { cards: 'train' },
      { policy: ['publish'] },
      { policy: ['approve'] },
      { interruption: ['train', 'train'] },
      { avatar: ['experiment'], quality: ['unknown'] },
    ].map((hidden) => ({ version: 0, hidden })),
  ])
    await admin.call(route, invalid, 400)
  assert.ok(!store.state.events.some((e) => e.type === audit))
  const hidden = Object.fromEntries(guideTracks.map((key) => [key, optionalSteps]))
  assert.deepEqual(await admin.call(route, { version: 0, hidden }), { version: 1, hidden })
})

test('指引与门禁和待审申请独立，租户不共享显示状态或版本锁', async (t) => {
  const { admin, account, browser } = await environment(t)
  const operator = await account('operator')
  const gate = await admin.call('/quality/release/config', {
    ...defaultReleaseConfig,
    enabled: true,
    protectInterruptions: true,
  })
  const base = await admin.call('/state')
  const policy = { ...base.policy, approval: 'all' }
  const report = await operator.call('/quality/compare', { policy })
  const pending = await operator.call('/quality/release/submit', {
    reportId: report.id,
    version: gate.version,
    note: '核对审批要求',
  })
  assert.equal(pending.status, 'pending')
  const before = await admin.call('/state')
  const guide = await admin.call(route, draft)
  const after = await admin.call('/state')
  assert.deepEqual(after.release, before.release)
  assert.deepEqual(after.policy, before.policy)
  assert.deepEqual(after.interruption, before.interruption)
  await operator.call('/policy', policy, 409)
  await operator.call('/interruption', { ...after.interruption, attackMs: 100 }, 409)
  const approved = await admin.call('/quality/release/approve', { id: pending.id, note: '审批要求符合预期' })
  assert.equal(approved.status, 'approved')
  const slug = 'guide-only'
  const password = credential()
  await admin.call('/tenants', { slug, name: '独立指引', password }, 201)
  const other = browser(false, slug)
  await other.call('/auth/login', { name: 'admin', password })
  assert.deepEqual((await other.call('/state')).strategyGuide ?? defaultStrategyGuide, defaultStrategyGuide)
  const hidden = { quality: ['experiment'] }
  assert.deepEqual(await other.call(route, { version: 0, hidden }), { version: 1, hidden })
  assert.deepEqual((await admin.call('/state')).strategyGuide, guide)
})

test('指引审计写入失败时内容和版本一起回滚，可按原版本重试', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    db.exec(
      `CREATE TRIGGER reject_guide BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='${audit}' BEGIN SELECT RAISE(ABORT,'guide_rejected'); END`,
    )
    assert.deepEqual(await admin.call(route, draft, 400), { error: 'guide_rejected' })
    db.exec('DROP TRIGGER reject_guide')
  } finally {
    db.close()
  }
  assert.deepEqual((await admin.call('/state')).strategyGuide ?? defaultStrategyGuide, defaultStrategyGuide)
  await reopenWorkspace()
  assert.deepEqual(await admin.call(route, draft), { ...draft, version: 1 })
})
