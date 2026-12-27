import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { credential, environment } from './httpFixture.ts'

async function setup(t: TestContext) {
  const env = await environment(t)
  const slug = 'branch'
  const password = credential()
  await env.admin.call('/tenants', { slug, name: '原名', password }, 201)
  const client = env.browser(false, slug)
  await client.call('/auth/login', { name: 'admin', password })
  const root = join(env.dir, 'tenants')
  const registry = new DatabaseSync(join(root, 'registry.sqlite'))
  const tenant = new DatabaseSync(join(root, slug, 'studio.sqlite'))
  t.after(() => {
    registry.close()
    tenant.close()
  })
  const patch = (body: object, status = 200) => env.admin.call('/tenants/' + slug, body, status, 'PATCH')
  const workspace = async () => (await client.call('/state')).settings.workspace
  const pending = () => registry.prepare('SELECT oldName FROM deferred WHERE slug=?').get(slug)?.oldName
  return { env, registry, tenant, patch, workspace, pending, client }
}

test('平台拒绝租户更名和停用时，租户名、有效登录和运行实例都不受影响', async (t) => {
  const { env, registry, patch, workspace, pending } = await setup(t)
  registry.exec("CREATE TRIGGER reject BEFORE UPDATE ON registry BEGIN SELECT RAISE(ABORT, 'reject'); END")
  await patch({ name: '幽灵', enabled: false }, 400)
  assert.equal(await workspace(), '原名')
  assert.equal(pending(), undefined)
  registry.exec('DROP TRIGGER reject')
  await env.reopenWorkspace()
  assert.equal(await workspace(), '原名')
  await patch({ name: '新名' })
  assert.equal(await workspace(), '新名')
})

test('租户库拒写时保留首个旧名，重启补齐最新名称，重复恢复不会多写审计事件', async (t) => {
  const { env, tenant, patch, workspace, pending } = await setup(t)
  tenant.exec("CREATE TRIGGER reject BEFORE INSERT ON workspace BEGIN SELECT RAISE(ABORT, 'reject'); END")
  try {
    assert.equal((await patch({ name: '中间名' }, 202)).nameSyncPending, true)
    assert.equal((await patch({ name: '最终名' }, 202)).name, '最终名')
    assert.equal(pending(), '原名')
    assert.equal(await workspace(), '原名')
  } finally {
    tenant.exec('DROP TRIGGER reject')
  }
  await env.reopenWorkspace()
  assert.equal(await workspace(), '最终名')
  assert.equal(pending(), undefined)
  await env.reopenWorkspace()
  assert.equal(
    tenant
      .prepare("SELECT count(*) n FROM events WHERE json_extract(body,'$.type')='config.tenant.renamed'")
      .get()?.n,
    1,
  )
})

test('启用被平台拒绝时不能访问停用租户，恢复启用时保留自定义工作空间名', async (t) => {
  const { client, registry, patch, tenant, pending } = await setup(t)
  const settings = (await client.call('/state')).settings
  await client.call('/settings', { ...settings, workspace: '店内定制' })
  await patch({ enabled: false })
  await patch({ name: '平台名' })
  registry.exec("CREATE TRIGGER reject BEFORE UPDATE ON registry BEGIN SELECT RAISE(ABORT, 'reject'); END")
  await patch({ enabled: true }, 400)
  await client.call('/state', undefined, 404)
  registry.exec('DROP TRIGGER reject')
  await patch({ enabled: true })
  assert.equal(pending(), undefined)
  assert.equal(
    tenant.prepare("SELECT json_extract(body,'$.settings.workspace') name FROM workspace").get()?.name,
    '店内定制',
  )
})

test('改名已同步但未确认时再次改名，不能把前次工作空间名误当成自定义名称', async (t) => {
  const { registry, patch, workspace, pending } = await setup(t)
  registry.exec("CREATE TRIGGER hold_ack BEFORE DELETE ON deferred BEGIN SELECT RAISE(ABORT,'hold'); END")
  await patch({ name: '中间名' }, 202)
  assert.equal(await workspace(), '中间名')
  registry.exec('DROP TRIGGER hold_ack')
  await patch({ name: '最终名' })
  assert.equal(await workspace(), '最终名')
  assert.equal(pending(), undefined)
})

test('停用提交失败保留登录，停用后清理中断也不得在重启启用后恢复旧登录', async (t) => {
  const { registry, patch, env, workspace, client } = await setup(t)
  registry.exec(`CREATE TABLE old_version (id INTEGER PRIMARY KEY);
    CREATE TABLE pending_version (id INTEGER REFERENCES old_version(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER refuse_disable AFTER UPDATE ON registry BEGIN INSERT INTO pending_version VALUES(99); END`)
  await patch({ enabled: false }, 400)
  assert.equal(await workspace(), '原名')
  registry.exec('DROP TRIGGER refuse_disable')
  const auth = new DatabaseSync(join(env.dir, 'tenants', 'branch', 'auth.sqlite'))
  try {
    auth.exec("CREATE TRIGGER offline BEFORE DELETE ON logins BEGIN SELECT RAISE(ABORT,'offline'); END")
    await patch({ enabled: false })
    await client.call('/state', undefined, 404)
    auth.exec('DROP TRIGGER offline')
    await env.reopenWorkspace()
    await patch({ enabled: true })
    await client.call('/state', undefined, 401)
  } finally {
    auth.close()
  }
})

test('停用后最终保存遇到写锁仍回执已停用，重启保留已提交的审批和唯一审计', async (t) => {
  const { tenant, patch, env, client } = await setup(t)
  const { id } = await client.call('/sessions', { agentId: 'mia' }, 201)
  await client.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
  const { tasks } = await client.call('/state')
  assert.equal(tasks[0].status, 'waiting_approval')
  tenant.exec('BEGIN IMMEDIATE')
  try {
    const disabled = await patch({ enabled: false }, 202)
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.closeFailed, true)
    await client.call('/state', undefined, 404)
    assert.equal(env.store.state.events.filter((e) => e.type === 'platform.tenant.disabled').length, 1)
  } finally {
    tenant.exec('ROLLBACK')
  }
  assert.equal((await patch({ enabled: true })).enabled, true)
  const read = () =>
    JSON.parse(String(tenant.prepare('SELECT body FROM jobs WHERE id=?').get(tasks[0].id)?.body))
  assert.deepEqual(read(), tasks[0])
  await env.reopenWorkspace()
  assert.deepEqual(read(), tasks[0])
  assert.equal(env.store.state.events.filter((e) => e.type === 'platform.tenant.disabled').length, 1)
})
