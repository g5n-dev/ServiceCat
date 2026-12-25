import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { on, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { leaseClient } from '../server/simLease.ts'
import { simRegistry } from '../server/simRegistry.ts'
import { credential } from './httpFixture.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-lease-'))
  const key = randomUUID()
  let now = Date.now()
  const registry = simRegistry(join(dir, 'leases.sqlite'), key, { now: () => now })
  const server = createServer(registry.app)
  const url = await listen(server)
  const nodes: (() => void)[] = []
  t.after(() => {
    for (const close of nodes) close()
    server.close()
    server.closeAllConnections()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    key,
    url,
    nodes,
    dir,
    server,
    tick(ms: number) {
      now += ms
    },
  }
}
test('单一权威原子选主、租户隔离、失效代次不能占用下一任，断线保留冷却', async (t) => {
  const { key, url, tick } = await fixture(t)
  assert.throws(() => leaseClient('default', 'http://example.com', key))
  assert.throws(() => leaseClient('default', url, 'bad'))
  await assert.rejects(leaseClient('default', url, randomUUID())!('sim', () => {}))
  let lost = 0
  const acquire = leaseClient('default', url, key)!
  const leases = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      acquire('sim', () => {
        lost++
      }),
    ),
  )
  const active = leases.filter((l) => l.status === 'fulfilled')
  assert.equal(active.length, 1)
  const first = active[0].value
  const tenant = await leaseClient('other', url, key)!('sim', () => {})
  assert.equal(tenant.epoch, 1)
  await tenant.close(false)
  const call = randomUUID()
  assert.ok(await first.reserve(call))
  tick(6001)
  await assert.rejects(acquire('sim', () => {}))
  tick(3000)
  const next = await acquire('sim', () => {})
  assert.equal(next.epoch, 2)
  assert.equal(await first.clear(call), false)
  assert.equal(lost, 1)
  await first.close(false)
  assert.ok(await next.reserve(randomUUID()))
  await next.close(false)
  await assert.rejects(acquire('sim', () => {}))
  tick(3000)
  const final = await acquire('sim', () => {})
  await final.close(false)
})

test('在途通话恢复票据一次有效，过期、错误设备、错误凭据与旧代次均不可重用', async (t) => {
  const { url, key, tick } = await fixture(t)
  const acquire = leaseClient('default', url, key)!
  const first = await acquire('a', () => {})
  const call = randomUUID()
  assert.ok(await first.reserve(call))
  const ticket = await first.connect(call)
  assert.ok(ticket)
  await assert.rejects(acquire('a', () => {}, ticket))
  tick(6001) // crash, no explicit release
  await assert.rejects(acquire('b', () => {}, ticket))
  await assert.rejects(acquire('a', () => {}, '0'.repeat(64)))
  await assert.rejects(acquire('a', () => {}))
  const next = await acquire('a', () => {}, ticket)
  assert.equal(next.resumed?.call, call)
  assert.equal(next.resumed?.elapsedMs, 6001)
  assert.notEqual(next.resumed?.ticket, ticket)
  await first.close(false)
  await next.close(true)
  await assert.rejects(acquire('a', () => {}, ticket))
  tick(20000)
  await assert.rejects(acquire('a', () => {}, next.resumed!.ticket))
  const idle = await acquire('a', () => {})
  assert.equal(idle.resumed, undefined)
  await idle.close(false)
})

test(
  '双实例共享租约 · 同时拨号仅一条指令，迁移已接通线路到人工，不重拨，协调器故障停止旧连接',
  { timeout: 20000 },
  async (t) => {
    const { dir, key, url, nodes, server: authority } = await fixture(t)
    const token = randomUUID(),
      password = credential(),
      number = '+15550100123'
    const env = {
      SERVICECAT_SIM_REGISTRY: url,
      SERVICECAT_SIM_REGISTRY_KEY: key,
      SERVICECAT_SIM_DEVICES: JSON.stringify([
        { tenant: 'default', id: 'line', token, agentId: 'mia', handoff: true, allowDial: [number] },
      ]),
      SERVICECAT_ADMIN_PASSWORD: password,
    }
    for (const [k, v] of Object.entries(env)) {
      const old = process.env[k]
      t.after(() => {
        if (old === undefined) delete process.env[k]
        else process.env[k] = old
      })
      process.env[k] = v
    }
    async function node(name: string) {
      const app = await createApp({ dataDir: join(dir, name), demos: false, detect: false })
      const server = createServer(app.app)
      const stop = mountVoice(server, app)
      const host = await listen(server)
      nodes.push(() => {
        stop()
        server.close()
        server.closeAllConnections()
        app.close()
      })
      const state = app.resolveTenant('default')!.store.state
      for (const kind of ['asr', 'tts'] as const)
        state.models.push({
          id: kind,
          name: kind,
          provider: 'openai',
          model: kind,
          active: true,
          kind,
          baseUrl: host + '/v1',
          hasKey: false,
          stream: false,
          maxTokens: 1,
          timeoutMs: 2000,
        })
      const login = await fetch(host + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'admin', password }),
      })
      assert.equal(login.status, 200)
      const cookie = login.headers.get('set-cookie')!.split(';')[0]
      async function dial() {
        const result = await fetch(host + '/api/sim/line', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ action: 'dial', number }),
        })
        await result.json()
        return result.status
      }
      function attach(ticket?: string) {
        const ws = new WebSocket(host.replace('http', 'ws') + '/api/sim/line/stream', {
          headers: {
            Authorization: 'Bearer ' + token,
            'X-ServiceCat-Handoff': 'v1',
            ...(ticket && { 'X-ServiceCat-Resume': ticket }),
          },
        })
        ws.on('open', () => ws.send(JSON.stringify({ type: 'capabilities', pause: true })))
        const packets = on(ws, 'message', { close: ['close'] })
        const read = async () => {
          const msg = await packets.next()
          return msg.done ? undefined : JSON.parse(String(msg.value[0]))
        }
        return { read, ws }
      }
      return { state, attach, dial }
    }
    const a = await node('a'),
      b = await node('b')
    const line = a.attach()
    assert.equal((await line.read()).type, 'ready')
    assert.equal(await b.attach().read(), undefined)
    const statuses = await Promise.all([a.dial(), a.dial(), b.dial()])
    assert.deepEqual(statuses.sort(), [200, 409, 409])
    const command = await line.read()
    assert.equal(command.type, 'dial')
    const callId = command.callId
    line.ws.send(JSON.stringify({ type: 'connected', callId }))
    const grant = await line.read()
    assert.equal(grant.type, 'recovery')
    assert.equal(grant.resumed, false)
    assert.equal((await line.read()).type, 'stream')
    line.ws.terminate()
    for (let i = 0; i < 100 && a.state.sessions[0].status !== 'ended'; i++) await delay(10)
    assert.equal(a.state.sessions[0].status, 'ended')
    let resumed = b.attach(grant.ticket)
    for (let i = 0; i < 20; i++) {
      const msg = await resumed.read()
      if (msg) {
        assert.equal(msg.type, 'ready')
        break
      }
      await delay(20)
      resumed = b.attach(grant.ticket)
    }
    const packet = await resumed.read()
    assert.equal(packet.type, 'recovery')
    assert.equal(packet.resumed, true)
    assert.equal(packet.callId, callId)
    assert.notEqual(packet.ticket, grant.ticket)
    assert.equal((await resumed.read()).type, 'stream')
    assert.equal(b.state.sessions[0].status, 'human')
    assert.equal(b.state.tasks.length, 0)
    assert.ok(!JSON.stringify(b.state.events).includes(packet.ticket))
    assert.ok(b.state.events.some((e) => e.type === 'sim.recovered' && e.data.callId === callId))
    assert.equal(await b.dial(), 409)
    const closed = once(resumed.ws, 'close')
    authority.close()
    authority.closeAllConnections()
    await closed
    assert.equal(b.state.sessions[0].status, 'ended')
    assert.equal(await b.dial(), 409)
  },
)

test('协调服务重启保留归属代次，确认结束后可再次使用同一设备', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-durable-'))
  const key = randomUUID()
  const file = join(dir, 'registry.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  async function run() {
    const registry = simRegistry(file, key)
    const server = createServer(registry.app)
    const url = await listen(server)
    const acquire = leaseClient('default', url, key)!
    return {
      acquire,
      close() {
        server.close()
        server.closeAllConnections()
        registry.close()
      },
    }
  }
  const before = await run()
  const owner = await before.acquire('a', () => {})
  const call = randomUUID()
  assert.ok(await owner.reserve(call))
  assert.ok(await owner.clear(call))
  assert.ok(await owner.reserve(randomUUID()))
  await owner.close(false)
  const idle = await before.acquire('b', () => {})
  await idle.close(false)
  before.close()
  const after = await run()
  try {
    await assert.rejects(after.acquire('a', () => {}))
    const newOwner = await after.acquire('b', () => {})
    assert.equal(newOwner.epoch, idle.epoch + 1)
    await newOwner.close(false)
  } finally {
    after.close()
  }
})
