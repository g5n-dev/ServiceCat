import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareInterruptions, restoreInterruption } from '../interruptionReplay.ts'
import { defaultReleaseConfig } from '../release.ts'
import type { State } from '../shared.ts'
import { defaultInterruption as base, interruptionFor, type Interruption } from '../speech.ts'
import { environment } from './httpFixture.ts'

const route = '/interruption'
const guard = { ...defaultReleaseConfig, enabled: false, protectInterruptions: true }
const slow = { ...base, attackMs: 100 }
const opening = { ...base, noiseMultiplier: 4, noiseCeiling: 0.06, backchannels: ['好的', '收到', '嗯嗯'] }

test('同一句话在普通语音、电话呼入、呼出开场和确认后读取各自策略，热更新沿用同一通话', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const text = '稍等一会'
  const overrides = {
    inbound: { ...base, mode: 'immediate', corrections: [text] },
    opening: { ...opening, stops: [text] },
    outbound: { ...base, backchannels: [text, '不要再来电'] },
  }
  await admin.call(route, { ...base, phone: overrides })
  const create = async (channel: 'voice' | 'phone', phone?: object) => {
    const { id } = await admin.call('/sessions', { agentId: 'mia', channel, phone }, 201)
    const path = '/sessions/' + id
    return {
      session: async () => ((await admin.call('/state')) as State).sessions.find((s) => s.id === id)!,
      decision: () => admin.call(path + '/speech', { text, partial: false }),
      send: (text: string) => admin.call(path + '/messages', { text }),
      answer: () => admin.call(path + '/call', { action: 'answer' }),
    }
  }
  const ordinary = await create('voice')
  const inbound = await create('phone')
  const callback = await create('phone', { direction: 'outbound', purpose: '咨询回访', contactId: 'TEST' })
  await callback.answer()
  assert.deepEqual(await ordinary.decision(), { mode: 'semantic', kind: 'normal' })
  assert.deepEqual(await inbound.decision(), { mode: 'immediate', kind: 'correct' })
  assert.deepEqual(await callback.decision(), { mode: 'semantic', kind: 'stop' })
  await callback.send(text)
  assert.equal((await callback.session()).phone?.phase, 'confirming')
  await callback.send('好的')
  assert.equal((await callback.session()).phone?.phase, 'connected')
  assert.deepEqual(await callback.decision(), { mode: 'semantic', kind: 'backchannel' })
  await callback.send(text)
  assert.equal((await callback.session()).messages.at(-1)?.caseInfo?.backchannel, true)
  await reopenWorkspace()
  assert.deepEqual(await callback.decision(), { mode: 'semantic', kind: 'backchannel' })
  await admin.call(route, { ...base, phone: { ...overrides, inbound: overrides.outbound } })
  assert.deepEqual(await inbound.decision(), { mode: 'semantic', kind: 'backchannel' })
  await inbound.send(text)
  assert.equal((await inbound.session()).messages.at(-1)?.caseInfo?.backchannel, true)
  await ordinary.send(text)
  assert.equal((await ordinary.session()).messages[0].caseInfo?.backchannel, undefined)
  await callback.send('不要再来电')
  assert.equal((await callback.session()).phone?.outcome, 'opted_out')
  await admin.call(route, { ...base, phone: {} })
  assert.deepEqual(await inbound.decision(), { mode: 'semantic', kind: 'normal' })
})

test('分阶段配置保存、重开及清除，旧客户端只修改通用配置，过期草稿不覆盖新阶段', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const phone = { inbound: { ...base, endMs: 260 }, opening }
  const initial = { ...base, phone }
  assert.deepEqual(await admin.call(route, { ...initial, previous: base }), initial)
  await reopenWorkspace()
  const live: Interruption = (await admin.call('/state')).interruption
  assert.deepEqual(live, initial)
  assert.deepEqual(interruptionFor(live, { direction: 'inbound', phase: 'connected' }), phone.inbound)
  assert.deepEqual(interruptionFor(live, { direction: 'outbound', phase: 'confirming' }), opening)
  assert.equal(interruptionFor(live, { direction: 'outbound', phase: 'connected' }), live)
  const generic = { ...base, threshold: 0.02, noiseMultiplier: 3.5, noiseCeiling: 0.08 }
  assert.deepEqual(await admin.call(route, generic), { ...generic, phone })
  const stale = { ...generic, phone }
  const next = { ...generic, phone: { ...phone, outbound: slow } }
  assert.deepEqual(await admin.call(route, { ...next, previous: stale }), next)
  await admin.call(route, { ...generic, phone: {}, previous: stale }, 409)
  assert.deepEqual((await admin.call('/state')).interruption, next)
  assert.deepEqual(await admin.call(route, { ...generic, phone: {}, previous: next }), generic)
  await reopenWorkspace()
  assert.deepEqual((await admin.call('/state')).interruption, generic)
})

test('通用和独立电话配置均校验声学范围、完整字段、词表冲突和嵌套，拒绝时不热更新', async (t) => {
  const { admin, store } = await environment(t)
  let updates = 0
  store.speechListeners.add(() => updates++)
  for (const invalid of [
    { noiseMultiplier: 0.99 },
    { noiseMultiplier: 8.1 },
    { noiseCeiling: 0.002 },
    { noiseCeiling: 0.201 },
    { attackMs: 21 },
    { mode: 'invalid' },
    { backchannels: ['停止！'] },
    { corrections: ['收'] },
  ]) {
    await admin.call(route, { ...base, ...invalid }, 400)
    await admin.call(route, { ...base, phone: { inbound: { ...base, ...invalid } } }, 400)
  }
  for (const phone of [
    { outbound: { threshold: 0.02 } },
    { opening: { ...base, phone: {} } },
    { unknown: base },
    { inbound: null },
    [],
  ])
    await admin.call(route, { ...base, phone }, 400)
  assert.equal(updates, 0)
  assert.deepEqual((await admin.call('/state')).interruption, base)
  const edges = {
    ...base,
    noiseMultiplier: 1,
    noiseCeiling: 0.003,
    phone: { outbound: { ...base, noiseMultiplier: 8, noiseCeiling: 0.2 } },
  }
  assert.deepEqual(await admin.call(route, edges), edges)
  assert.equal(updates, 1)
})

test('固定场景同时检查新增和撤销的阶段，通用及其他阶段的改善不抵消单项退步', () => {
  const saved = { ...slow, phone: { inbound: base, opening: slow } }
  const draft = { ...slow, phone: { opening: base, outbound: { ...base, corrections: [] } } }
  const report = compareInterruptions(saved, draft)
  assert.equal(report.rows.length, 32)
  assert.equal(report.passed, report.baseline)
  assert.deepEqual(report.regressions, ['电话呼入 · 短句停止', '呼出通话 · 轻声修正'])
  assert.equal(compareInterruptions(base, base).rows.length, 8)
  assert.deepEqual(restoreInterruption(saved, base), base)
})

test('新增阶段的词表或自适应底噪配置导致漏检时，运营和管理员均不能绕过打断保护', async (t) => {
  const { admin, account, store } = await environment(t)
  const operator = await account('operator')
  await admin.call('/quality/release/config', guard)
  const weaker = { ...opening, stops: opening.stops.filter((s) => s !== '别说了') }
  const blocked = await operator.call(route, { ...base, phone: { opening: weaker } }, 409)
  assert.deepEqual(blocked.regressions, ['呼出开场 · 短句停止'])
  const strict = { ...base, noiseMultiplier: 8 }
  const result = await admin.call(route, { ...base, phone: { outbound: strict }, previous: base }, 409)
  assert.ok(result.regressions.includes('呼出通话 · 轻声停止'))
  assert.equal(store.state.events.filter((e) => e.type === 'config.interruption.saved').length, 0)
  const capped = { ...base, phone: { outbound: { ...strict, noiseCeiling: 0.012 } } }
  assert.deepEqual(await admin.call(route, capped), capped)
})

test('删除阶段或回滚到无独立阶段的旧快照时，按当时继承的通用配置检查门禁', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  await admin.call(route, slow)
  const old = await admin.call('/versions', { note: '仅含通用策略' })
  const saved = { ...slow, phone: { opening: base } }
  await admin.call(route, saved)
  const safe = await admin.call('/versions', { note: '开场使用更快门限' })
  await admin.call('/quality/release/config', guard)
  const cleared = await admin.call(route, { ...slow, phone: {} }, 409)
  const rolled = await admin.call('/versions/' + old.id + '/rollback', {}, 409)
  for (const blocked of [cleared, rolled]) assert.deepEqual(blocked.regressions, ['呼出开场 · 短句停止'])
  await reopenWorkspace()
  const state = await admin.call('/state')
  assert.deepEqual(state.interruption, saved)
  assert.equal(state.versions[0].id, safe.id)
  assert.deepEqual(await admin.call(route, { ...base, phone: {}, previous: saved }), base)
})
