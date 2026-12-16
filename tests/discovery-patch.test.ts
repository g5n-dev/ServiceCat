import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultDiscovery } from '../intentDiscovery.ts'
import { project } from '../server/access.ts'
import { seed } from '../server/seed.ts'

test('高频意图扫描增量只投给运营与管理员，不重复传输规则或吞掉同批消息', () => {
  const state = seed(true)
  state.intentDiscovery = { config: defaultDiscovery, revision: 3, reviews: [] }
  const event = { ...state.events[0], type: 'config.discovery.ran', sessionId: '', data: { scanned: 7 } }
  const batch = {
    config: true,
    reset: false,
    events: [event, state.events[0]],
    sessions: [state.sessions[0]],
    tasks: [],
  }
  for (const role of ['customer', 'agent', 'operator', 'admin'] as const) {
    const user = { id: 'observer', role, name: 'observer' }
    const json = JSON.parse(JSON.stringify(project(state, user, batch)))
    assert.equal(json.rules, undefined)
    assert.equal(json.models, undefined)
    if (role === 'customer' || role === 'agent') {
      assert.equal(json.intentDiscovery, undefined)
      assert.equal(json.events, undefined)
      continue
    }
    assert.deepEqual(json.intentDiscovery, state.intentDiscovery)
    assert.equal(json.sessions[0].id, state.sessions[0].id)
    const mixed = { ...batch, events: [event, { ...event, type: 'config.interruption.saved' }] }
    const patch = project(state, user, mixed)
    assert.deepEqual('interruption' in patch && patch.interruption, state.interruption)
    const full = project(state, user, { ...batch, events: [event, { ...event, type: 'config.rules.saved' }] })
    assert.deepEqual('rules' in full && full.rules, state.rules)
  }
})
