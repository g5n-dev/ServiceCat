import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { MockEnvironment, stableHash } from '../../server/tau2/env.ts'
import { dataDir } from '../../server/tau2/paths.ts'

function mockEnv(): MockEnvironment {
  return MockEnvironment.fromSnapshot(join(dataDir(), 'domains/mock'))
}

test('loads bundled mock db and policy', () => {
  const env = mockEnv()
  assert.equal(env.domainName, 'mock')
  assert.match(env.policy, /Mock Domain Policy/)
  assert.ok(env.toolSignatures.length > 0)
})

test('create_task mutates the db and the hash changes', () => {
  const env = mockEnv()
  const before = env.getDbHash()
  env.makeToolCall('assistant', 'create_task', { user_id: 'user_1', title: 'New' })
  assert.notEqual(env.getDbHash(), before)
})

test('clone is independent: mutating the clone does not affect the source', () => {
  const a = mockEnv()
  const before = a.getDbHash()
  const b = a.clone()
  b.makeToolCall('assistant', 'create_task', { user_id: 'user_1', title: 'Clone' })
  assert.equal(a.getDbHash(), before)
  assert.notEqual(a.getDbHash(), b.getDbHash())
})

test('unknown tool throws', () => {
  const env = mockEnv()
  assert.throws(() => env.makeToolCall('assistant', 'nonexistent_tool', {}), /Unknown assistant tool/)
})

test('stableHash is order-independent for object keys', () => {
  assert.equal(stableHash({ a: 1, b: 2 }), stableHash({ b: 2, a: 1 }))
})
