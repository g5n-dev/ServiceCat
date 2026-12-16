import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Ajv } from 'ajv'
import type { Capability, Connection, State } from '../shared.ts'
import { resolveCapability } from '../server/connections.ts'
import { prepare } from '../server/tools.ts'

test('连接器按注册能力复用 Schema 编译，地址和凭据每次重读，换 Schema 或租户必须重新校验', (t) => {
  const compile = t.mock.method(Ajv.prototype, 'compile')
  const c: Connection = {
    id: 'shop',
    name: '门店',
    kind: 'http',
    url: 'https://example.org',
    enabled: true,
    auth: 'bearer',
    secret: 'first',
  }
  const state = { connections: [c] } as State
  const cap: Capability = {
    id: 'lookup',
    name: '查库存',
    description: '',
    kind: 'http',
    method: 'POST',
    connectionId: c.id,
    url: '/stock',
    enabled: true,
    risk: 'low',
    timeoutMs: 1000,
    schema: '{"type":"object","required":["q"]}',
  }
  const resolve = () => resolveCapability(state, cap)
  const first = resolve()
  prepare(first, { q: '1' })
  c.url = 'https://example.net'
  c.secret = 'next'
  for (let i = 0; i < 50; i++) {
    const bound = resolve()
    assert.equal(bound.secret, 'next')
    assert.equal(prepare(bound, { q: i }).url.href, 'https://example.net/stock')
  }
  assert.equal(first.secret, 'first')
  assert.equal(compile.mock.callCount(), 1)
  assert.throws(() => prepare(resolve(), {}), /未通过 Schema/)
  cap.schema = '{"type":"object","required":["order"]}'
  assert.throws(() => prepare(resolve(), { q: '1' }), /未通过 Schema/)
  prepare(resolve(), { order: '1' })
  assert.equal(compile.mock.callCount(), 2)
  prepare(resolveCapability(state, { ...cap }), { order: '2' })
  assert.equal(compile.mock.callCount(), 3)
  c.enabled = false
  assert.throws(resolve, /停用/)
})
