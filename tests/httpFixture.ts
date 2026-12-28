import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../server/app.ts'

export const credential = () => randomBytes(20).toString('base64url')
export async function environment(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-permissions-'))
  const original = process.env.SERVICECAT_ADMIN_PASSWORD
  const password = credential()
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const start = () => createApp({ dataDir: dir, detect: false, demos: false })
  let service = await start()
  if (original === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
  else process.env.SERVICECAT_ADMIN_PASSWORD = original
  async function reopenWorkspace() {
    service.close()
    service = await start()
  }
  const server = createServer((req, res) => service.app(req, res)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api'
  function browser(customer = false, tenant = '') {
    const root =
      (tenant ? base.replace(/\/api$/, '/t/' + tenant + '/api') : base) + (customer ? '/client' : '')
    let cookie = ''
    async function request(
      path: string,
      body?: unknown,
      method = body === undefined ? 'GET' : 'POST',
      signal?: AbortSignal,
      headers: Record<string, string> = {},
    ) {
      const res = await fetch(root + path, {
        method,
        signal,
        headers: { ...headers, cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const auth = res.headers.get('set-cookie')
      if (auth) cookie = auth.split(';')[0]
      return res
    }
    async function call(
      path: string,
      body?: unknown,
      status = 200,
      method = body === undefined ? 'GET' : 'POST',
      signal?: AbortSignal,
    ) {
      const res = await request(path, body, method, signal)
      assert.equal(
        res.status,
        status,
        method + ' ' + path + ' expected ' + status + ', received ' + res.status,
      )
      return res.json()
    }
    async function events() {
      const res = await fetch(root + '/events', { headers: { cookie }, signal: AbortSignal.timeout(3000) })
      assert.equal(res.status, 200)
      const stream = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      let pending = ''
      async function read() {
        while (!pending.includes('\n\n')) {
          const { done, value } = await stream.read()
          if (done) throw new Error('event stream ended before expected frame')
          pending += value
        }
        const end = pending.indexOf('\n\n')
        const raw = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const [type, data] = raw.split('\n')
        return { type: type.slice(7), data: JSON.parse(data.slice(6)) }
      }
      return { read, cancel: () => stream.cancel() }
    }
    async function download(path: string) {
      const url = new URL(path, root)
      assert.equal(url.origin, new URL(root).origin)
      return fetch(url, { headers: { cookie }, redirect: 'error' })
    }
    return { call, request, events, download }
  }
  const admin = browser()
  await admin.call('/auth/login', { name: 'admin', password })
  async function account(role: 'operator' | 'customer' | 'agent', name: string = role) {
    const client = browser(role === 'customer')
    const auth = { name, password: credential() }
    await admin.call('/auth/users', { ...auth, role }, 201)
    assert.equal((await client.call('/auth/login', auth)).user.role, role)
    return client
  }
  const guest = browser(true)
  assert.equal((await guest.call('/auth/guest', {})).user.role, 'customer')
  return {
    server,
    dir,
    admin,
    account,
    guest,
    browser,
    reopenWorkspace,
    get store() {
      return service.store
    },
  }
}
