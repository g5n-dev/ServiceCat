import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { credential, environment } from './httpFixture.ts'

const directory = '/auth/directory'
const base = '/api/scim/v2'
const users = base + '/Users'
const schemas = ['urn:ietf:params:scim:schemas:core:2.0:User']
const replace = (value: object) => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations: [{ op: 'Replace', value }],
})
const rotate = (version: number, role = 'agent') => ({ version, role, action: 'rotate' })
async function workspace(t: TestContext) {
  const env = await environment(t)
  const health = await env.admin.download('/api/health')
  await health.text()
  const origin = new URL(health.url).origin
  const initial = await env.admin.call(directory)
  const settings = await env.admin.call(directory, rotate(initial.version))
  const token: string = settings.token
  const read = (path: string, auth = token) => call(path, 200, 'GET', undefined, auth)
  async function call(
    path: string,
    status: number,
    method = 'GET',
    body?: unknown,
    auth = token,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: { 'content-type': 'application/scim+json', authorization: 'Bearer ' + auth, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(response.status, status, method + ' ' + path)
    if (status === 204) return
    const result = await response.json()
    if (response.headers.get('content-type')?.includes('application/scim+json')) {
      assert.ok(result.schemas.length)
      if (status >= 400) assert.equal(result.status, String(status))
    }
    if (result.meta?.version) assert.equal(response.headers.get('etag'), result.meta.version)
    return result
  }
  return { env, initial, settings, read, token, call }
}

test('目录独立凭证仅管理员可轮换，拒绝客户路径、跨域、浏览器会话及过期配置', async (t) => {
  const { env, initial, settings, token, call, read } = await workspace(t)
  assert.deepEqual(initial, { version: 0, enabled: false, role: 'agent', count: 0 })
  assert.equal(settings.enabled, true)
  assert.equal(settings.version, 1)
  assert.equal(token.length, 43)
  assert.equal((await env.admin.call(directory)).token, undefined)
  assert.equal(readFileSync(join(env.dir, 'auth.sqlite')).includes(token), false)
  assert.equal(JSON.stringify(env.store.state.events).includes(token), false)
  const op = await env.account('operator')
  await op.call(directory, undefined, 403)
  await op.call(directory, rotate(1), 403)
  await env.guest.call(directory, undefined, 404)
  await env.admin.call(directory, rotate(1, 'admin'), 400)
  await env.admin.call(directory, rotate(0), 409)
  await env.admin.call('/scim/v2/Users', undefined, 401)
  await call('/api/client/scim/v2/Users', 404)
  await call('/api/CLIENT/scim/v2/Users', 404)
  await call('/api/auth/directory', 401)
  await call(users, 403, 'GET', undefined, token, { origin: 'https://other.invalid' })
  await call(users, 403, 'GET', undefined, token, { 'sec-fetch-site': 'cross-site' })
  await call(users, 415, 'POST', {}, token, { 'content-type': 'text/plain' })
  await call('/api/auth/login', 415, 'POST', {})
  const cfg = await read(base + '/ServiceProviderConfig')
  assert.equal(cfg.patch.supported, true)
  assert.equal(cfg.changePassword.supported, false)
  assert.equal(cfg.etag.supported, true)
  const next = await env.admin.call(directory, rotate(1))
  assert.notEqual(next.token, token)
  await call(users, 401)
  await env.reopenWorkspace()
  assert.equal((await read(users, next.token)).totalResults, 0)
  const disabled = await env.admin.call(directory, { version: 2, action: 'disable', role: 'operator' })
  assert.deepEqual(disabled, { version: 3, enabled: false, role: 'agent', count: 0 })
  await call(users, 401, 'GET', undefined, next.token)
})

test('员工可分批导入、等值过滤并按版本更新，保留未激活员工和独立身份', async (t) => {
  const { env, call, read } = await workspace(t)
  const first = await call(users, 201, 'POST', {
    schemas,
    userName: ' Ａlice ',
    externalId: '0001',
    displayName: '销售甲',
  })
  assert.deepEqual(first.schemas, schemas)
  assert.equal(first.userName, 'Alice')
  assert.equal(first.active, true)
  assert.ok(first.meta.location.endsWith(users + '/' + first.id))
  assert.equal(first.password, undefined)
  const url = users + '/' + first.id
  assert.deepEqual(await read(url), first)
  const second = await call(users, 201, 'POST', { userName: 'B', active: false, externalId: '0002' })
  assert.equal(second.active, false)
  const page = await read(users + '?startIndex=2&count=1')
  assert.equal(page.totalResults, 2)
  assert.equal(page.startIndex, 2)
  assert.equal(page.itemsPerPage, 1)
  assert.deepEqual(page.Resources, [second])
  const countOnly = await read(users + '?count=0')
  assert.equal(countOnly.totalResults, 2)
  assert.deepEqual(countOnly.Resources, [])
  for (const filter of ['userName eq "aLiCe"', 'externalId eq "0001"']) {
    const list = await read(users + '?filter=' + encodeURIComponent(filter))
    assert.deepEqual(list.Resources, [first])
  }
  const invalid = await call(users + '?filter=' + encodeURIComponent('userName co "A"'), 400)
  assert.equal(invalid.scimType, 'invalidFilter')
  const edited = await call(url, 200, 'PATCH', {
    Operations: [
      { op: 'remove', path: 'displayName' },
      { op: 'replace', path: schemas[0] + ':userName', value: 'Anew' },
      { op: 'Add', value: { active: false } },
    ],
  })
  assert.equal(edited.displayName, undefined)
  assert.equal(edited.active, false)
  assert.notEqual(edited.meta.version, first.meta.version)
  await call(url, 412, 'PATCH', replace({ active: true }), undefined, { 'if-match': first.meta.version })
  await call(url, 412, 'DELETE', undefined, undefined, { 'if-match': first.meta.version })
  assert.deepEqual(await read(url), edited)
  const updated = await call(
    url,
    200,
    'PUT',
    { schemas, userName: 'Anew', displayName: '销售二组', externalId: '0001', active: true },
    undefined,
    { 'if-match': edited.meta.version },
  )
  assert.equal(updated.active, true)
  assert.equal(updated.displayName, '销售二组')
  assert.equal(updated.externalId, '0001')
  const noChange = await call(url, 200, 'PATCH', replace({ displayName: '销售二组' }))
  assert.equal(noChange.meta.version, updated.meta.version)
  const info = await env.admin.call(directory)
  assert.equal(info.count, 2)
  assert.ok(info.lastSync > 0)
  await env.reopenWorkspace()
  assert.deepEqual(await read(url), updated)
  const local = (await env.admin.call('/auth/users')).find((a: { id: string }) => a.id === first.id)
  assert.deepEqual(local, {
    id: first.id,
    name: 'Anew',
    displayName: '销售二组',
    directory: true,
    externalId: '0001',
    role: 'agent',
    enabled: true,
  })
})

test('本地员工、管理员和客户均不可接管，外部密码角色与半成功更新被拒绝', async (t) => {
  const { env, read, call } = await workspace(t)
  await env.account('agent', '本地')
  await env.account('customer', '客户')
  for (const local of await env.admin.call('/auth/users')) {
    await call(users, 409, 'POST', { userName: local.name.toUpperCase() })
    await call(users + '/' + local.id, 404)
    await call(users + '/' + local.id, 404, 'PATCH', replace({ active: false }))
    await call(users + '/' + local.id, 404, 'DELETE')
  }
  const valid = { userName: 'employee', externalId: 'ref' }
  for (const field of [
    { password: credential() },
    { role: 'admin' },
    { roles: [{ value: 'operator' }] },
    { userName: 'a'.repeat(65) },
    { externalId: 'e'.repeat(129) },
    { active: 'false' },
    { id: 'pinned' },
  ])
    await call(users, 400, 'POST', { ...valid, ...field })
  await call(users, 413, 'POST', { userName: 'a'.repeat(18000) })
  assert.equal((await read(users)).totalResults, 0)
  const member = await call(users, 201, 'POST', valid)
  await call(users, 409, 'POST', { userName: 'other', externalId: 'ref' })
  await call(users, 409, 'POST', { userName: 'ＥＭＰＬＯＹＥＥ' })
  const url = users + '/' + member.id
  await call(url, 409, 'PATCH', replace({ userName: 'admin' }))
  await call(url, 400, 'PUT', { userName: 'John', externalId: 'unrelated' })
  for (const path of ['roles', 'password', 'role', 'externalId', 'enabled', 'id', 'active']) {
    await call(url, 400, 'PATCH', {
      Operations: [
        { op: 'replace', path: 'displayName', value: 'x' },
        { op: 'replace', path, value: 'admin' },
      ],
    })
  }
  assert.deepEqual(await read(url), member)
  await env.admin.call('/auth/users', { name: valid.userName, role: 'admin', password: credential() }, 409)
  for (const change of [{ role: 'admin' }, { enabled: false }, { role: 'operator', password: credential() }])
    await env.admin.call('/auth/users/' + member.id, change, 409, 'PUT')
  assert.equal(JSON.stringify(await env.admin.call('/auth/users')).includes('digest'), false)
  assert.equal(JSON.stringify(await env.admin.call('/auth/users')).includes('salt'), false)
})

test('本地重置密码后可登录，目录停用、角色更新和移出时撤销现有会话', async (t) => {
  const { env, read, call, token } = await workspace(t)
  const member = await call(users, 201, 'POST', { userName: 'agent-one' })
  const url = users + '/' + member.id
  const local = '/auth/users/' + member.id
  const client = env.browser()
  const login = { name: member.userName, password: credential() }
  await client.call('/auth/login', login, 401)
  assert.equal((await env.admin.call(local, { password: login.password }, 200, 'PUT')).directory, true)
  await client.call('/auth/login', login)
  const stream = await client.events()
  assert.equal((await stream.read()).type, 'snapshot')
  await call(url, 200, 'PATCH', replace({ active: false }))
  assert.equal((await stream.read()).type, 'expired')
  await stream.cancel()
  assert.deepEqual(await client.call('/auth/me'), {})
  await client.call('/auth/login', login, 401)
  await call(url, 200, 'PATCH', replace({ active: true }))
  await client.call('/auth/login', login)
  const settings = await env.admin.call(directory, rotate(1, 'operator'))
  await call(url, 401, 'GET', undefined, token)
  assert.deepEqual(await client.call('/auth/me'), {})
  assert.equal((await client.call('/auth/login', login)).user.role, 'operator')
  await call(url, 204, 'DELETE', undefined, settings.token)
  await call(url, 404, 'GET', undefined, settings.token)
  assert.deepEqual(await client.call('/auth/me'), {})
  await client.call('/auth/login', login, 401)
  assert.equal((await read(users, settings.token)).totalResults, 0)
  assert.equal((await env.admin.call(directory)).count, 0)
  const removed = (await env.admin.call('/auth/users')).find((a: { id: string }) => a.id === member.id)
  assert.equal(removed.directoryRemoved, true)
  assert.equal(removed.enabled, false)
  await env.admin.call(local, { enabled: true }, 409, 'PUT')
  await env.admin.call(local, { password: credential() }, 409, 'PUT')
  await call(users, 409, 'POST', { userName: member.userName }, settings.token)
  const events = env.store.state.events.filter((e) => e.type.startsWith('config.directory.'))
  assert.ok(events.some((e) => e.type === 'config.directory.removed'))
  assert.equal(JSON.stringify(events).includes(login.password), false)
})

test('租户隔离、停用与重启后目录授权独立', async (t) => {
  const { env, token, call, read } = await workspace(t)
  const password = credential()
  const tenant = env.browser(false, 'north')
  await env.admin.call('/tenants', { slug: 'north', name: '北区', password }, 201)
  await tenant.call('/auth/login', { name: 'admin', password })
  const north = await tenant.call(directory, rotate(0, 'operator'))
  const route = '/t/north' + users
  await call(route, 401, 'GET', undefined, token)
  await call(users, 401, 'GET', undefined, north.token)
  const person = { userName: 'A', externalId: 'same' }
  const one = await call(users, 201, 'POST', person)
  const two = await call(route, 201, 'POST', person, north.token)
  assert.notEqual(one.id, two.id)
  await call(route + '/' + one.id, 404, 'GET', undefined, north.token)
  assert.equal(
    (await read(route, north.token)).Resources[0].meta.location.endsWith(route + '/' + two.id),
    true,
  )
  await env.admin.call('/tenants/north', { enabled: false }, 200, 'PATCH')
  await call(route, 404, 'GET', undefined, north.token)
  await env.admin.call('/tenants/north', { enabled: true }, 200, 'PATCH')
  assert.equal((await read(route, north.token)).Resources[0].id, two.id)
  assert.equal((await read(users)).Resources[0].id, one.id)
})

test('审计写入失败回滚成员与凭证更改，无未授权的预留账号', async (t) => {
  const { env, call, read } = await workspace(t)
  const db = new DatabaseSync(join(env.dir, 'auth.sqlite'))
  t.after(() => db.close())
  db.exec(
    "CREATE TRIGGER refuse_directory BEFORE INSERT ON directory_audit BEGIN SELECT RAISE(ABORT,'audit blocked'); END;",
  )
  await call(users, 500, 'POST', { userName: 'blocked' })
  assert.equal((await read(users)).totalResults, 0)
  assert.equal((await env.admin.call('/auth/users')).length, 1)
  assert.equal((await env.admin.call(directory)).lastSync, undefined)
  await env.admin.call(directory, rotate(1), 400)
  assert.equal((await env.admin.call(directory)).version, 1)
  db.exec('DROP TRIGGER refuse_directory')
  assert.equal((await call(users, 201, 'POST', { userName: 'blocked' })).userName, 'blocked')
})
