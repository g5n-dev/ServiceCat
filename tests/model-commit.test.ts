import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createGateway } from '../server/gateway.ts'
import { environment } from './httpFixture.ts'

const sample = {
  provider: 'openai',
  name: '本地测试',
  model: 'demo',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'fixture-old',
}

for (const operation of ['首次创建', '替换密钥', '清除密钥', '切换默认', '取消默认', '删除'] as const) {
  test('SQLite 拒绝模型写入后恢复内存、密文、审计事件和重启状态 · ' + operation, async (t) => {
    const env = await environment(t)
    const call = env.admin.call
    const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
    const keys = join(env.dir, 'model-keys.json')
    const read = () => (existsSync(keys) ? readFileSync(keys, 'utf8') : undefined)
    const first = operation === '首次创建' ? undefined : await call('/models', sample, 201)
    const second =
      operation === '切换默认'
        ? await call('/models', { ...sample, name: '备选', apiKey: 'fixture-two' }, 201)
        : undefined
    const path = '/models/' + first?.id
    const before = read()
    const models = await call('/models')
    const events = structuredClone(env.store.state.events)
    try {
      db.exec(`CREATE TRIGGER fail_model BEFORE INSERT ON events
        WHEN json_extract(NEW.body,'$.type') LIKE 'model.%'
        BEGIN SELECT RAISE(ABORT,'fixture_rejected'); END`)
      const failures = {
        首次创建: () => call('/models', sample, 400),
        切换默认: () => call('/models/' + second.id + '/activate', {}, 400),
        取消默认: () => call(path + '/deactivate', {}, 400),
        删除: () => call(path, undefined, 400, 'DELETE'),
        清除密钥: () => call(path, { clearKey: true }, 400, 'PUT'),
        替换密钥: () => call(path, { apiKey: 'fixture-new', baseUrl: sample.baseUrl + '/other' }, 400, 'PUT'),
      }
      const failure = await failures[operation]()
      assert.match(failure.error, /fixture_rejected/)
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_model')
      db.close()
    }
    assert.equal(read(), before)
    assert.deepEqual(await call('/models'), models)
    assert.deepEqual(env.store.state.events, events)
    assert.ok(!readdirSync(env.dir).some((name) => name.startsWith('model-keys.json.')))
    // Salvaging a failed write must not require a restart. Saving metadata
    // reuses the still-running gateway's in-memory key and original scope.
    if (first) await call(path, { name: sample.name }, 200, 'PUT')
    env.store.emit('config.after', '')
    env.store.save()
    await env.reopenWorkspace()
    assert.deepEqual(await call('/models'), models)
    assert.deepEqual(
      env.store.state.events.map((e) => e.type),
      [...events.map((e) => e.type), ...(first ? ['model.updated'] : []), 'config.after'],
    )
    if (first) {
      const gateway = createGateway({ ...env.store, dataDir: env.dir })
      assert.equal(gateway.resolve('chat').key, sample.apiKey)
      await call(path, { apiKey: 'fixture-retry' }, 200, 'PUT')
      assert.equal(createGateway({ ...env.store, dataDir: env.dir }).resolve('chat').key, 'fixture-retry')
    } else {
      const retry = await call('/models', sample, 201)
      assert.equal(retry.active, true)
    }
  })
}

test('密文文件写入失败时不修改模型或审计，修复目录后可重试', async (t) => {
  const env = await environment(t)
  const path = join(env.dir, 'model-keys.json')
  mkdirSync(path)
  const before = structuredClone(env.store.state.events)
  try {
    await env.admin.call('/models', sample, 400)
    assert.deepEqual(await env.admin.call('/models'), [])
    assert.deepEqual(env.store.state.events, before)
    assert.ok(!readdirSync(env.dir).some((name) => name.startsWith('model-keys.json.')))
  } finally {
    rmdirSync(path)
  }
  const retry = await env.admin.call('/models', sample, 201)
  assert.equal(retry.hasKey, true)
  assert.equal(createGateway({ ...env.store, dataDir: env.dir }).resolve('chat').key, sample.apiKey)
})
