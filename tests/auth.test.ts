import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { createAuth } from '../server/auth.ts'

const randomPassword = () => randomBytes(18).toString('base64url')

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-auth-'))
  const path = join(dir, 'admin-password')
  const supplied = process.env.SERVICECAT_ADMIN_PASSWORD
  delete process.env.SERVICECAT_ADMIN_PASSWORD
  let auth = createAuth(dir)
  const initial = readFileSync(path, 'utf8').trim()
  const app = express()
  app.use(express.json())
  app.use('/api/auth', (req, res, next) => auth.router(req, res, next))
  app.use('/api/client/auth', (req, res, next) => auth.router(req, res, next))
  app.use(((_e, _q, res, _next) => {
    res.status(400).json({ error: '输入无效' })
  }) as express.ErrorRequestHandler)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    if (supplied !== undefined) process.env.SERVICECAT_ADMIN_PASSWORD = supplied
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
    auth.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/auth'
  function client() {
    const cookies = new Map<string, string>()
    return async (path: string, data?: unknown, method = data ? 'POST' : 'GET', customer = false) => {
      const cookie = Array.from(cookies, ([k, v]) => k + '=' + v).join('; ')
      const response = await fetch((customer ? base.replace('/api/auth', '/api/client/auth') : base) + path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
      })
      const header = response.headers.get('set-cookie')
      if (header) {
        const [field, value] = header.split(';')[0].split('=')
        cookies.set(field, value)
      }
      return { code: response.status, body: await response.json(), header }
    }
  }
  return {
    client,
    path,
    initial,
    restart() {
      auth.close()
      auth = createAuth(dir)
    },
  }
}

test('initial credentials are random, session survives a restart, admin rotation revokes all logins and retires the startup file', async (t) => {
  const { path, client, initial, restart } = await fixture(t)
  const admin = client(),
    second = client()
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.ok(initial.length >= 20)
  assert.deepEqual((await admin('/me')).body, {})
  assert.equal((await admin('/users')).code, 401)
  const login = await admin('/login', { name: 'admin', password: initial })
  assert.equal(login.body.user.role, 'admin')
  assert.match(login.header!, /HttpOnly/i)
  assert.match(login.header!, /SameSite=Strict/i)
  assert.equal((await admin('/guest', {})).code, 409)
  const route = '/users/' + login.body.user.id
  assert.equal((await admin(route, { enabled: false }, 'PUT')).code, 409)
  restart()
  assert.deepEqual((await admin('/me')).body.user, login.body.user)
  assert.equal((await second('/login', { name: 'admin', password: initial })).code, 200)
  const password = randomPassword()
  assert.equal((await admin(route, { password }, 'PUT')).code, 200)
  assert.ok(!existsSync(path))
  assert.deepEqual((await admin('/me')).body, {})
  assert.deepEqual((await second('/me')).body, {})
  restart()
  assert.equal((await second('/login', { name: 'admin', password })).code, 200)
  assert.equal((await second('/logout', {})).code, 200)
  assert.deepEqual((await second('/me')).body, {})
})

test('customer and employee sign-ins remain independent in a shared browser', async (t) => {
  const { client, initial } = await fixture(t)
  const browser = client()
  const staff = { name: 'admin', password: initial }
  assert.equal((await browser('/login', staff)).body.user.role, 'admin')
  assert.deepEqual((await browser('/me', undefined, 'GET', true)).body, {})
  assert.equal((await browser('/login', staff, 'POST', true)).code, 403)
  assert.equal((await browser('/guest', {}, 'POST', true)).body.user.role, 'customer')
  assert.equal((await browser('/me')).body.user.role, 'admin')
  await browser('/logout', {}, 'POST', true)
  assert.equal((await browser('/me')).body.user.role, 'admin')
  assert.deepEqual((await browser('/me', undefined, 'GET', true)).body, {})
})

test('guest owner is unique, customer-only and persistent until logout', async (t) => {
  const { client, restart } = await fixture(t)
  const a = client(),
    b = client()
  const first = (await a('/guest', {})).body.user
  const second = (await b('/guest', {})).body.user
  assert.equal(first.role, 'customer')
  assert.equal(second.role, 'customer')
  assert.notEqual(first.id, second.id)
  restart()
  assert.deepEqual((await a('/me')).body.user, first)
  assert.deepEqual((await a('/guest', {})).body.user, first)
  assert.equal((await a('/users')).code, 403)
  assert.equal((await b('/users', {})).code, 403)
  await a('/logout', {})
  assert.notEqual((await a('/guest', {})).body.user.id, first.id)
  assert.deepEqual((await b('/me')).body.user, second)
})

test('account management is admin-only, supports operators, service agents and customers, and enforces disable immediately', async (t) => {
  const { client, initial } = await fixture(t)
  const admin = client()
  await admin('/login', { name: 'admin', password: initial })
  assert.equal(
    (await admin('/users', { name: '无效角色', password: randomPassword(), role: 'other' })).code,
    400,
  )
  for (const role of ['operator', 'agent', 'customer']) {
    const name = '本地 ' + role
    const password = randomPassword()
    const account = await admin('/users', { name, password, role })
    assert.equal(account.code, 201)
    assert.equal((await admin('/users', { name: name.toUpperCase(), password, role })).code, 409)
    const user = client()
    const login = await user('/login', { name, password })
    assert.equal(login.body.user.role, role)
    assert.equal((await user('/users')).code, 403)
    const route = '/users/' + account.body.id
    assert.equal((await user(route, { enabled: true }, 'PUT')).code, 403)
    assert.equal((await admin(route, { enabled: false }, 'PUT')).body.enabled, false)
    assert.deepEqual((await user('/me')).body, {})
    assert.equal((await admin(route, { enabled: true }, 'PUT')).body.enabled, true)
    assert.deepEqual((await user('/me')).body, {})
  }
  const users = await admin('/users')
  assert.equal(users.body.length, 4)
  for (const u of users.body) assert.deepEqual(Object.keys(u).sort(), ['enabled', 'id', 'name', 'role'])
})
