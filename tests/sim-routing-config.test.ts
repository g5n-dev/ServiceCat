import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SimDevice } from '../sim.ts'
import { loadBindings } from '../server/simProtocol.ts'
import { credential, environment } from './httpFixture.ts'

test('实时转写分流仅可部署时授权，直通不依赖工作区语音，分流只需增加 TTS', async (t) => {
  const previous = {
    SERVICECAT_SIM_DEVICES: process.env.SERVICECAT_SIM_DEVICES,
    SERVICECAT_REALTIME_KEY: process.env.SERVICECAT_REALTIME_KEY,
    SERVICECAT_REALTIME_URL: process.env.SERVICECAT_REALTIME_URL,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
  })
  const direct = {
    tenant: 'default',
    id: 'direct',
    agentId: 'mia',
    token: 'a'.repeat(40),
    engine: 'realtime',
    allowedEngines: ['realtime', 'parallel', 'cascade'],
  }
  const routed = { ...direct, id: 'routed', token: 'b'.repeat(40), realtimeRouting: 'intent' }
  const guided = { ...direct, id: 'guided', token: 'c'.repeat(40), realtimeRouting: 'guided' }
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([{ ...direct, realtimeRouting: 'unsafe' }])
  assert.throws(() => loadBindings('default'), /配置无效/)
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([direct, routed, guided])
  process.env.SERVICECAT_REALTIME_KEY = credential()
  process.env.SERVICECAT_REALTIME_URL = 'ws://127.0.0.1:1/realtime?model=fixture'
  const { admin } = await environment(t)
  const devices = async (): Promise<SimDevice[]> => (await admin.call('/sim')).devices
  assert.deepEqual(
    (await devices()).map((d) => [d.id, d.realtimeRouting, d.ready]),
    [
      ['direct', 'direct', true],
      ['routed', 'intent', false],
      ['guided', 'guided', false],
    ],
  )
  const apply = { action: 'configure', engine: 'realtime', arbitrationMs: 120 }
  await admin.call('/sim/direct', { ...apply, realtimeRouting: 'intent' }, 400)
  await admin.call('/sim/routed', { ...apply, realtimeRouting: 'direct' }, 400)
  await admin.call('/sim/routed', { ...apply, realtimeRouting: 'guided' }, 400)
  await admin.call(
    '/models',
    {
      name: 'TTS',
      kind: 'tts',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'voice',
      active: true,
    },
    201,
  )
  assert.deepEqual(
    (await devices()).map((d) => [d.realtimeRouting, d.ready]),
    [
      ['direct', true],
      ['intent', true],
      ['guided', true],
    ],
  )
  for (const engine of ['parallel', 'cascade']) {
    const switched = await admin.call('/sim/routed', { ...apply, engine })
    assert.equal(switched.ready, false)
  }
  const restored = await admin.call('/sim/routed', apply)
  assert.equal(restored.realtimeRouting, 'intent')
  assert.equal(restored.ready, true)
  delete process.env.SERVICECAT_REALTIME_KEY
  assert.deepEqual(
    (await devices()).map((d) => d.ready),
    [false, false, false],
  )
})

test('主路与候选独立配置，兼容历史授权且不允许混用或越权', async (t) => {
  const saved = process.env.SERVICECAT_SIM_DEVICES
  t.after(() => {
    if (saved === undefined) delete process.env.SERVICECAT_SIM_DEVICES
    else process.env.SERVICECAT_SIM_DEVICES = saved
  })
  const read = (route: Record<string, unknown>) => {
    process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
      { tenant: 'default', id: 'phone', agentId: 'mia', token: 'c'.repeat(40), ...route },
    ])
    return loadBindings('default')[0]
  }
  assert.equal(read({}).engine, 'cascade')
  assert.equal(read({ primary: 'cascade' }).engine, 'cascade')
  assert.equal(read({ primary: 'realtime', greetingCandidate: false }).engine, 'realtime')
  assert.deepEqual(read({ primary: 'cascade', greetingCandidate: true }), read({ engine: 'parallel' }))
  for (const invalid of [
    { primary: 'realtime', greetingCandidate: true },
    { primary: 'parallel' },
    { greetingCandidate: true },
    { primary: 'cascade', engine: 'realtime' },
    { engine: 'cascade', greetingCandidate: true },
    { primary: 'cascade', greetingCandidate: true, allowedEngines: ['cascade'] },
  ])
    assert.throws(() => read(invalid), /配置无效/)
  read({ primary: 'cascade', allowedEngines: ['cascade', 'realtime'] })
  const { admin } = await environment(t)
  const apply = { action: 'configure', primary: 'cascade', arbitrationMs: 120 }
  await admin.call('/sim/phone', { ...apply, greetingCandidate: true }, 403)
  await admin.call('/sim/phone', { ...apply, engine: 'parallel' }, 400)
  await admin.call('/sim/phone', { ...apply, primary: 'realtime', greetingCandidate: true }, 400)
  await admin.call('/sim/phone', { action: 'configure', arbitrationMs: 120 }, 400)
  const updated = await admin.call('/sim/phone', { ...apply, primary: 'realtime', greetingCandidate: false })
  assert.equal(updated.engine, 'realtime')
})
