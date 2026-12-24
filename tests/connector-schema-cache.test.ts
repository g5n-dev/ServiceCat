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

test('多能力 Schema 按最近使用回收，持续访问的能力复用，定义较大时先受字节预算约束', async (t) => {
  const { schemaCacheLimits } = await import('../server/toolValidation.ts')
  const compile = t.mock.method(Ajv.prototype, 'compile')
  const prototype: Capability = {
    id: 'hot',
    name: 'hot',
    description: '',
    kind: 'http',
    method: 'GET',
    url: 'https://example.org',
    enabled: true,
    risk: 'low',
    timeoutMs: 5000,
    schema: '{"type":"object"}',
  }
  const caps = Array.from({ length: schemaCacheLimits.entries + 1 }, (_, n) => ({
    ...prototype,
    id: 'query' + n,
  }))
  for (const cap of caps) {
    prepare(cap, {})
    prepare(prototype, {})
  }
  assert.equal(compile.mock.callCount(), caps.length + 1)
  prepare(caps.at(-1)!, {})
  assert.equal(compile.mock.callCount(), caps.length + 1)
  prepare(caps[0], {})
  assert.equal(compile.mock.callCount(), caps.length + 2)
  const large = JSON.stringify({ type: 'object', description: '查'.repeat(16000) })
  const total = Math.ceil(schemaCacheLimits.sourceBytes / Buffer.byteLength(large))
  assert.ok(total < schemaCacheLimits.entries)
  const before = compile.mock.callCount()
  for (const cap of caps.slice(0, total)) {
    cap.schema = large
    prepare(cap, {})
  }
  prepare(caps[0], {})
  assert.equal(compile.mock.callCount(), before + total + 1)
})

test('同一能力反复编辑也受编译器条数与字节预算约束，热校验器可跨批复用', async (t) => {
  const { schemaCacheLimits } = await import('../server/toolValidation.ts')
  const compile = t.mock.method(Ajv.prototype, 'compile')
  const hot: Capability = {
    id: 'inventory',
    name: '库存',
    description: '',
    kind: 'http',
    url: 'https://example.org',
    method: 'POST',
    enabled: true,
    risk: 'low',
    timeoutMs: 5000,
    schema: '{"type":"object","required":["product"]}',
  }
  const draft = { ...hot, id: 'draft' }
  prepare(hot, { product: '1' })
  for (let i = 0; i <= schemaCacheLimits.entries; i++) {
    draft.schema = JSON.stringify({ type: 'object', description: String(i) })
    prepare(draft, {})
  }
  const small = compile.mock.calls
  assert.notEqual(small[0].this, small.at(-1)!.this)
  const source = '查'.repeat(16000)
  const total = Math.ceil(schemaCacheLimits.sourceBytes / Buffer.byteLength(source)) + 1
  for (let i = 0; i < total; i++) {
    draft.schema = JSON.stringify({ type: 'object', description: source + i })
    prepare(draft, {})
  }
  const large = compile.mock.calls.slice(-total)
  assert.notEqual(large[0].this, large.at(-1)!.this)
  const before = compile.mock.callCount()
  assert.throws(() => prepare(hot, {}), /未通过 Schema.*product/)
  prepare(hot, { product: '2' })
  assert.equal(compile.mock.callCount(), before)
})
