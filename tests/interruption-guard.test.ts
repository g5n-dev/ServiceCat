import assert from 'node:assert/strict'
import { test } from 'node:test'
import { interruptionSuite } from '../interruptionReplay.ts'
import { defaultReleaseConfig } from '../release.ts'
import { defaultInterruption as baseline } from '../speech.ts'
import { environment } from './httpFixture.ts'

const config = '/quality/release/config'
const guard = { ...defaultReleaseConfig, enabled: false, protectInterruptions: true }
const slow = { ...baseline, attackMs: 100 }
const withoutStop = (word: string) => ({ ...baseline, stops: baseline.stops.filter((w) => w !== word) })
const rollback = (id: string) => '/versions/' + id + '/rollback'

test('打断保护独立于上线门禁，仅管理员可开关；旧客户端修改其他门槛不清除保护', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  await operator.call(config, guard, 403)
  await admin.call(config, { ...guard, protectInterruptions: 'false' }, 400)
  const saved = await admin.call(config, guard)
  assert.equal(saved.protectInterruptions, true)
  await admin.call(config, { ...guard, protectInterruptions: false }, 409)
  const legacy = { ...defaultReleaseConfig, version: saved.version, minSamples: 12 }
  delete legacy.protectInterruptions
  const changed = await admin.call(config, legacy)
  assert.equal(changed.protectInterruptions, true)
  assert.equal(changed.enabled, false)
  assert.equal(changed.minSamples, 12)
  await reopenWorkspace()
  assert.deepEqual((await admin.call('/state')).release.config, changed)
  const off = { ...changed, enabled: true, protectInterruptions: false }
  await operator.call(config, off, 403)
  const blocked = await operator.call('/interruption', slow, 409)
  assert.match(blocked.error, /打断回归/)
  await admin.call(config, off)
  assert.deepEqual(await operator.call('/interruption', slow), slow)
})

test('启用后直接提交声学或语义退步均被拒绝，省略 previous 也不能绕过或触发热更新', async (t) => {
  const env = await environment(t)
  const operator = await env.account('operator')
  await env.admin.call(config, guard)
  const updates: number[] = []
  env.store.speechListeners.add(() => updates.push(env.store.state.interruption.attackMs))
  for (const [actor, next, name] of [
    [operator, slow, '短句停止'],
    [env.admin, { ...baseline, threshold: 0.015, previous: baseline }, '轻声停止'],
    [operator, withoutStop('别说了'), '短句停止'],
  ] as const) {
    const result = await actor.call('/interruption', next, 409)
    assert.match(result.error, /打断回归/)
    assert.equal(result.suite, interruptionSuite)
    assert.deepEqual(result.regressions, [name])
  }
  assert.deepEqual(updates, [])
  assert.deepEqual((await env.admin.call('/state')).interruption, baseline)
  assert.ok(!env.store.state.events.some((e) => e.type === 'config.interruption.saved'))
})

test('只拦新增退步，既有失败可逐项修复；整库回滚不可重新引入旧失败或生成伪备份', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const operator = await env.account('operator')
  const safeId = env.store.state.versions[0].id
  const missingStop = withoutStop('停止')
  const broken = { ...missingStop, attackMs: slow.attackMs }
  await operator.call('/interruption', broken)
  const snapshot = await operator.call('/versions', { note: '保护启用前的旧参数' })
  await admin.call(config, guard)
  const partial = await operator.call('/interruption', { ...missingStop, previous: broken })
  assert.deepEqual(partial, missingStop)
  // 修复停止词也不能换取原本通过的声学样本退步。
  const traded = await operator.call('/interruption', { ...slow, previous: partial }, 409)
  assert.match(traded.error, /打断回归/)
  assert.deepEqual(traded.regressions, ['短句停止'])
  assert.deepEqual(await operator.call('/interruption', { ...baseline, previous: partial }), baseline)
  const before = await admin.call('/state')
  await operator.call('/policy', { ...before.policy, allowPredict: !before.policy.allowPredict })
  const current = await admin.call('/state')
  const blocked = await operator.call(rollback(snapshot.id), { expectedScope: 'workspace' }, 409)
  assert.match(blocked.error, /打断回归/)
  assert.deepEqual(blocked.regressions, ['短句停止', '轻声停止'])
  await env.reopenWorkspace()
  const after = await admin.call('/state')
  assert.deepEqual(after.policy, current.policy)
  assert.deepEqual(after.interruption, baseline)
  assert.deepEqual(after.versions, current.versions)
  assert.deepEqual(after.release, current.release)
  await operator.call(rollback(safeId), { expectedScope: 'workspace' })
  const restored = await admin.call('/state')
  assert.deepEqual(restored.policy, before.policy)
  assert.deepEqual(restored.interruption, baseline)
})

test('旧快照缺 sustainRatio 时按 1 恢复，带 previous 的下一次保存可继续执行', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const snapshot = await admin.call('/versions', { note: '历史打断参数' })
  const legacy = env.store.state.versions[0].interruption!
  Reflect.deleteProperty(legacy, 'sustainRatio')
  env.store.save()
  await env.reopenWorkspace()
  await admin.call('/interruption', { ...baseline, sustainRatio: 0.75 })
  await admin.call(rollback(snapshot.id), {})
  const restored = (await admin.call('/state')).interruption
  assert.deepEqual(restored, baseline)
  const next = { ...baseline, sustainRatio: 0.9 }
  assert.deepEqual(await admin.call('/interruption', { ...next, previous: restored }), next)
})
