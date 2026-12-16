import assert from 'node:assert/strict'
import { test } from 'node:test'
import { credential, environment } from './httpFixture.ts'

test('企业员工调整角色后，旧登录和实时连接全部失效，重新登录取得新权限', async (t) => {
  const { admin, browser } = await environment(t)
  const tenant = 'green'
  const owner = browser(false, tenant)
  const password = credential()
  await admin.call('/tenants', { slug: tenant, name: '绿洲', password }, 201)
  await owner.call('/auth/login', { name: 'admin', password })
  const staff = { name: '员工', password: credential() }
  const employee = await owner.call('/auth/users', { ...staff, role: 'agent' }, 201)
  const path = '/auth/users/' + employee.id
  await admin.call(path, { role: 'operator' }, 404, 'PUT')
  const first = browser(false, tenant)
  const second = browser(false, tenant)
  for (const client of [first, second]) await client.call('/auth/login', staff)
  await first.call(path, { role: 'admin' }, 403, 'PUT')
  await owner.call(path, { role: 'agent' }, 200, 'PUT')
  assert.equal((await first.call('/auth/me')).user.role, 'agent')
  const streams = await Promise.all([first.events(), second.events()])
  for (const stream of streams) assert.equal((await stream.read()).type, 'snapshot')
  const updated = await owner.call(path, { role: 'operator' }, 200, 'PUT')
  assert.deepEqual(updated, { ...employee, role: 'operator' })
  for (const stream of streams) assert.equal((await stream.read()).type, 'expired')
  for (const client of [first, second]) await client.call('/state', undefined, 401)
  assert.equal((await first.call('/auth/login', staff)).user.role, 'operator')
  await first.call('/auth/users', undefined, 403)
  await owner.call(path, { role: 'admin' }, 200, 'PUT')
  await first.call('/auth/users', undefined, 401)
  assert.equal((await first.call('/auth/login', staff)).user.role, 'admin')
  assert.equal((await first.call('/auth/users')).length, 2)
  await first.call('/tenants', undefined, 403)
  assert.equal((await admin.call('/auth/users')).length, 1)
})

test('仅启用中的管理员可作为替补，拒绝联合停用、改密和降级，允许交接后自降级', async (t) => {
  const { admin, browser } = await environment(t)
  const id = (await admin.call('/auth/me')).user.id
  const path = '/auth/users/' + id
  const replacement = { name: '交接', password: credential() }
  const backup = await admin.call('/auth/users', { ...replacement, role: 'admin' }, 201)
  const other = '/auth/users/' + backup.id
  await admin.call(other, { enabled: false }, 200, 'PUT')
  for (const input of [
    { role: 'operator' },
    { role: 'agent', enabled: true },
    { role: 'agent', password: credential(), enabled: false },
    { enabled: false },
  ]) {
    assert.match((await admin.call(path, input, 409, 'PUT')).error, /至少保留/)
  }
  const disabled = await admin.call(other, { role: 'agent' }, 200, 'PUT')
  assert.equal(disabled.enabled, false)
  await admin.call(other, { role: 'admin', enabled: true }, 200, 'PUT')
  const next = browser()
  await next.call('/auth/login', replacement)
  await admin.call(path, { role: 'agent' }, 200, 'PUT')
  await admin.call('/state', undefined, 401)
  await next.call(other, { role: 'operator' }, 409, 'PUT')
  const list = await next.call('/auth/users')
  assert.equal(
    list.filter((row: { role: string; enabled: boolean }) => row.role === 'admin' && row.enabled).length,
    1,
  )
})

test('客户和员工身份独立，拒绝跨类型变更和未知角色', async (t) => {
  const { admin, account } = await environment(t)
  const customer = await account('customer')
  const id = (await customer.call('/auth/me')).user.id
  const mine = (await admin.call('/auth/me')).user.id
  await admin.call('/auth/users/' + id, { role: 'admin' }, 409, 'PUT')
  await admin.call('/auth/users/' + mine, { role: 'customer' }, 400, 'PUT')
  await admin.call('/auth/users/' + mine, { role: 'other' }, 400, 'PUT')
  assert.equal((await customer.call('/auth/me')).user.role, 'customer')
})
