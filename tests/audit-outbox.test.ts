import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { credential, environment } from './httpFixture.ts'

async function setup(t: TestContext) {
  const env = await environment(t)
  const auth = new DatabaseSync(join(env.dir, 'auth.sqlite'))
  const registry = new DatabaseSync(join(env.dir, 'tenants', 'registry.sqlite'))
  const workspace = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => {
    auth.close()
    registry.close()
    workspace.close()
  })
  const count = (type: string) => env.store.state.events.filter((e) => e.type === type).length
  const rotate = (status = 200) =>
    env.admin.call('/auth/directory', { version: 0, role: 'agent', action: 'rotate' }, status)
  return { env, auth, registry, workspace, count, rotate }
}

// Fail at COMMIT, after every statement in the source DB has succeeded.
function failCommit(db: DatabaseSync, table: 'directory_audit' | 'registry') {
  db.exec(`CREATE TABLE audit_parent (id INTEGER PRIMARY KEY);
           CREATE TABLE audit_child (id INTEGER REFERENCES audit_parent(id) DEFERRABLE INITIALLY DEFERRED);
           CREATE TRIGGER refuse_commit AFTER INSERT ON ${table}
           BEGIN INSERT INTO audit_child VALUES(42); END`)
}
const queued = (db: DatabaseSync) => db.prepare('SELECT count(*) n FROM audit_outbox').get()!.n

test('员工目录事务最后提交失败时，主记录、审计表和工作台事件同时保持旧值', async (t) => {
  const { env, auth, count, rotate } = await setup(t)
  failCommit(auth, 'directory_audit')
  await rotate(400)
  assert.equal((await env.admin.call('/auth/directory')).version, 0)
  assert.equal(auth.prepare('SELECT count(*) n FROM directory_audit').get()!.n, 0)
  assert.equal(queued(auth), 0)
  assert.equal(count('config.directory.rotate'), 0)
  await env.reopenWorkspace()
  assert.equal(count('config.directory.rotate'), 0)
  auth.exec('DROP TRIGGER refuse_commit')
  assert.equal((await rotate()).version, 1)
  assert.equal(count('config.directory.rotate'), 1)
})

test('租户创建提交失败只移除当次创建且未发布的目录，已有目录不受影响', async (t) => {
  const { env, registry, count } = await setup(t)
  failCommit(registry, 'registry')
  const slug = 'shop-test'
  const body = { slug, name: '分店', password: credential() }
  const dir = join(env.dir, 'tenants', slug)
  await env.admin.call('/tenants', body, 400)
  assert.equal(existsSync(dir), false)
  assert.equal(count('platform.tenant.created'), 0)
  assert.equal(queued(registry), 0)
  await env.browser(false, slug).call('/state', undefined, 404)
  registry.exec('DROP TRIGGER refuse_commit')
  await env.admin.call('/tenants', body, 201)
  assert.equal(count('platform.tenant.created'), 1)
  const other = join(env.dir, 'tenants', 'occupied')
  mkdirSync(other)
  writeFileSync(join(other, 'keep'), 'existing')
  await env.admin.call('/tenants', { ...body, slug: 'occupied' }, 400)
  assert.equal(readFileSync(join(other, 'keep'), 'utf8'), 'existing')
  assert.equal(queued(registry), 0)
})

test('工作台拒收目录和平台事件时业务保持成功，重启补发，确认失败不会重复投递', async (t) => {
  const { env, auth, registry, workspace, count, rotate } = await setup(t)
  workspace.exec(
    "CREATE TRIGGER offline BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type') IN ('config.directory.rotate','platform.tenant.created') BEGIN SELECT RAISE(ABORT,'offline'); END",
  )
  const settings = await rotate()
  assert.equal(settings.version, 1)
  await env.admin.call('/tenants', { slug: 'local-shop', name: '门店', password: credential() }, 201)
  assert.equal(queued(auth), 1)
  assert.equal(queued(registry), 1)
  assert.equal(count('config.directory.rotate'), 0)
  assert.equal(count('platform.tenant.created'), 0)
  assert.ok(!String(auth.prepare('SELECT body FROM audit_outbox').get()!.body).includes(settings.token))
  workspace.exec('DROP TRIGGER offline')
  auth.exec("CREATE TRIGGER fail_ack BEFORE DELETE ON audit_outbox BEGIN SELECT RAISE(ABORT,'ack'); END")
  await env.reopenWorkspace()
  assert.equal(queued(auth), 1)
  assert.equal(queued(registry), 0)
  assert.equal(count('config.directory.rotate'), 1)
  assert.equal(count('platform.tenant.created'), 1)
  auth.exec('DROP TRIGGER fail_ack')
  await env.reopenWorkspace()
  assert.equal(queued(auth), 0)
  assert.equal(count('config.directory.rotate'), 1)
  assert.equal(count('platform.tenant.created'), 1)
  assert.equal((await env.admin.call('/auth/directory')).version, 1)
})

test('静默忽略源记录时拒绝业务，忽略工作台事件时保留待同步记录', async (t) => {
  const { env, auth, workspace, count, rotate } = await setup(t)
  auth.exec('CREATE TRIGGER skip_source BEFORE INSERT ON audit_outbox BEGIN SELECT RAISE(IGNORE); END')
  await rotate(400)
  assert.equal((await env.admin.call('/auth/directory')).version, 0)
  auth.exec('DROP TRIGGER skip_source')
  workspace.exec(
    "CREATE TRIGGER skip_event BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.directory.rotate' BEGIN SELECT RAISE(IGNORE); END",
  )
  await rotate()
  assert.equal(queued(auth), 1)
  assert.equal(count('config.directory.rotate'), 0)
  workspace.exec('DROP TRIGGER skip_event')
  await env.reopenWorkspace()
  assert.equal(queued(auth), 0)
  assert.equal(count('config.directory.rotate'), 1)
})
