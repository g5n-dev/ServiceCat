import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { defaultDiscovery, type DiscoveryState } from '../intentDiscovery.ts'
import { credential, environment } from './httpFixture.ts'
import { examples, interval, minute, path, read, run, settings } from './intentDiscoveryFixture.ts'

type Env = Awaited<ReturnType<typeof environment>>
const scans = (env: Env) => env.store.state.events.filter((e) => e.type === 'config.discovery.ran')

// Keep mocked timers in their own test process. Existing HTTP connections
// from the SSE suite must finish and clear their timeouts on the real clock.
test('定时发现生命周期', async (scheduler) => {
  // Keep one monotonic virtual clock for the HTTP pool and all of the
  // workspaces opened and closed by these cases.
  scheduler.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const tick = (ms: number) => scheduler.mock.timers.tick(ms)
  await scheduler.test(
    '无页面自动扫描，空闲或无变化不写入，逾期只补跑一次，禁用和重新配置撤销旧定时器',
    async (t) => {
      const env = await environment(t)
      const db = new DatabaseSync(join(env.dir, 'studio.sqlite'), { readOnly: true })
      t.after(() => db.close())
      const version = () => db.prepare('PRAGMA data_version').get()?.data_version
      const initial = await read(env)
      const quiet = version()
      tick(interval - 1)
      assert.equal(env.store.state.intentDiscovery!.last, undefined)
      tick(1)
      const empty = await read(env)
      assert.equal(empty.last!.at, initial.nextAt)
      assert.equal(empty.nextAt, Date.now() + interval)
      assert.equal(empty.last!.scanned, 0)
      assert.equal(version(), quiet)
      assert.equal(scans(env).length, 0)
      await examples(env)
      tick(interval)
      const first = await read(env)
      assert.equal(first.last!.source, 'scheduled')
      assert.equal(first.last!.groups[0].count, 3)
      assert.equal(first.revision, 1)
      assert.equal(scans(env).length, 1)
      const steady = version()
      tick(interval)
      const unchanged = await read(env)
      assert.equal(unchanged.revision, first.revision)
      assert.equal(unchanged.last!.at, first.nextAt)
      assert.equal(unchanged.nextAt, Date.now() + interval)
      assert.equal(version(), steady)
      env.store.state.intentDiscovery!.nextAt = Date.now() - 10 * interval
      await env.reopenWorkspace()
      tick(0)
      const recovered = await read(env)
      assert.equal(recovered.last?.at, Date.now())
      assert.equal(recovered.nextAt, Date.now() + interval)
      assert.equal(scans(env).length, 1)
      const saved = await env.admin.call(settings, {
        revision: recovered.revision,
        config: { ...defaultDiscovery, intervalMinutes: 1 },
      })
      assert.equal(saved.nextAt, Date.now() + minute)
      const disabled = await env.admin.call(settings, {
        revision: saved.revision,
        config: { ...defaultDiscovery, enabled: false },
      })
      assert.equal(disabled.nextAt, undefined)
      tick(interval * 2)
      assert.deepEqual(await read(env), disabled)
      const manual = await env.admin.call(run, { revision: disabled.revision })
      assert.equal(manual.last.source, 'manual')
      assert.equal(manual.nextAt, undefined)
      await env.reopenWorkspace()
      tick(interval)
      assert.deepEqual(await read(env), manual)
    },
  )

  await scheduler.test('数据库拒绝写入时配置与事件同时回滚，后台退避一分钟后仅重试一次', async (t) => {
    const env = await environment(t)
    await examples(env)
    const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
    t.after(() => db.close())
    const initial = await read(env)
    db.exec(`CREATE TRIGGER reject_discovery BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type') LIKE 'config.discovery.%'
    BEGIN SELECT RAISE(ABORT,'test only'); END`)
    await env.admin.call(settings, { revision: 0, config: { ...defaultDiscovery, enabled: false } }, 400)
    await env.admin.call(run, { revision: 0 }, 400)
    tick(interval)
    assert.deepEqual(await read(env), initial)
    assert.equal(env.store.state.events.filter((e) => e.type.startsWith('config.discovery')).length, 0)
    db.exec('DROP TRIGGER reject_discovery')
    tick(minute - 1)
    assert.equal(scans(env).length, 0)
    tick(1)
    const restored = await read(env)
    assert.equal(restored.last?.source, 'scheduled')
    assert.equal(restored.revision, 1)
    assert.equal(restored.nextAt, Date.now() + interval)
    assert.equal(scans(env).length, 1)
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM events WHERE json_extract(body,'$.type') LIKE 'config.discovery.%'",
        )
        .get()?.n,
      1,
    )
    await env.reopenWorkspace()
    assert.deepEqual(await read(env), restored)
  })

  await scheduler.test('停用租户的后台停止，重新启用时跨过的多个周期只补一次，不影响默认租户', async (t) => {
    const env = await environment(t)
    const slug = 'localshop'
    const password = credential()
    await env.admin.call('/tenants', { slug, name: '商店', password }, 201)
    const client = env.browser(false, slug)
    await client.call('/auth/login', { name: 'admin', password })
    const guest = env.browser(true, slug)
    await guest.call('/auth/guest', {})
    await examples({ guest })
    const initial = await client.call(settings, {
      revision: 0,
      config: { ...defaultDiscovery, intervalMinutes: 1 },
    })
    const route = '/tenants/' + slug
    await env.admin.call(route, { enabled: false }, 200, 'PATCH')
    tick(8 * minute)
    const archive = new DatabaseSync(join(env.dir, 'tenants', slug, 'studio.sqlite'), { readOnly: true })
    try {
      const doc = archive.prepare('SELECT body FROM workspace WHERE id=1').get()!
      assert.deepEqual(JSON.parse(String(doc.body)).intentDiscovery, initial)
    } finally {
      archive.close()
    }
    await env.admin.call(route, { enabled: true }, 200, 'PATCH')
    tick(0)
    await client.call('/auth/login', { name: 'admin', password })
    const recovered: DiscoveryState = await client.call(path)
    assert.equal(recovered.last?.at, Date.now())
    assert.equal(recovered.last?.source, 'scheduled')
    assert.equal(recovered.revision, 2)
    assert.equal(recovered.nextAt, Date.now() + minute)
    assert.equal(recovered.last?.groups[0].count, 3)
    const tenantState = await client.call('/state')
    assert.equal(
      tenantState.events.filter((e: { type: string }) => e.type === 'config.discovery.ran').length,
      1,
    )
    assert.equal((await read(env)).last, undefined)
    assert.equal(scans(env).length, 0)
  })
})
