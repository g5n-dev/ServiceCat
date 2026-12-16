import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { DocumentEntry, Match } from '../knowledge.ts'
import { library } from '../server/knowledge.ts'
import { credential, environment } from './httpFixture.ts'

const day = 86400000
const query = '耳机保修'
const article = { title: query, content: '耳机保修三年。', keywords: [query] }
const tenant = '/knowledge/tenant/documents/'
const platform = '/knowledge/platform/documents/'
const search = '/knowledge/search'
function workdir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-age-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('按完整复核周期降权，先排再取五条，不能放宽准入或让弱命中压过强命中', (t) => {
  const dir = workdir(t)
  const lib = library(dir, 'tenant')
  t.after(() => lib.close())
  const now = Date.now()
  const stale = { ...article, sourceUpdatedAt: now - day * 90 }
  lib.save(
    ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, ...stale })),
    true,
  )
  lib.save(
    [
      { id: 'z', ...article },
      { id: 'weak', ...article, title: '服务说明', content: '保障三年。' },
    ],
    true,
  )
  const before = lib.search(query, now - 1)
  assert.deepEqual(
    before.map((x) => x.id),
    ['a', 'b', 'c', 'd', 'e'],
  )
  const after = lib.search(query, now)
  assert.deepEqual(
    after.map((x) => x.id),
    ['z', 'a', 'b', 'c', 'd'],
  )
  assert.equal(after[0].score, after[1].score)
  assert.equal(after[0].freshnessPenalty, 0)
  assert.equal(after[1].reviewAfterDays, 90)
  assert.equal(after[1].freshnessDays, 90)
  assert.equal(after[1].freshnessPenalty, 2)
  assert.equal(after[1].rankScore, after[1].score + 12 - 2)
  assert.equal(lib.search(query, now + 90 * day)[1].freshnessPenalty, 4)
  assert.equal(lib.search(query, now + 900 * day)[1].freshnessPenalty, 6)
  assert.deepEqual(lib.search('手机保修多久', now), [])
})

test('旧版数据库用已发布正文的时间，草稿、同文重发、撤回重发均不能更新年龄，正文变化后重置', (t) => {
  const dir = workdir(t)
  const now = Date.now()
  const old = now - 200 * day
  const doc = { id: 'a', ...article }
  const legacy = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  legacy.exec(
    'CREATE TABLE articles(id TEXT PRIMARY KEY,draft TEXT,updatedAt INTEGER,live TEXT,publishedAt INTEGER)',
  )
  legacy
    .prepare('INSERT INTO articles VALUES(?,?,?,?,?)')
    .run(doc.id, JSON.stringify({ ...doc, content: '新草稿' }), now, JSON.stringify(doc), old)
  legacy.close()
  let lib = library(dir, 'tenant')
  t.after(() => lib.close())
  const current = () => lib.search(query, now)[0]
  assert.equal(current().publishedAt, old)
  assert.equal(current().freshnessPenalty, 4)
  lib.save([{ ...doc, title: '耳机保修期限', sourceUpdatedAt: now }], true)
  assert.equal(current().publishedAt, old)
  assert.equal(current().freshnessAt, old)
  lib.remove(doc.id, true)
  assert.deepEqual(lib.search(query), [])
  lib.close()
  lib = library(dir, 'tenant')
  lib.save([doc], true)
  assert.equal(current().freshnessAt, old)
  assert.equal(current().freshnessDays, 200)
  const republished = current().publishedAt
  const [activeRow] = lib.list(true)
  const verifiedAt = lib.verify(doc.id, activeRow.revision!)
  assert.ok(verifiedAt)
  assert.equal(lib.search(query, verifiedAt + day * 90 - 1)[0].freshnessPenalty, 0)
  assert.equal(lib.search(query, verifiedAt + day * 90)[0].freshnessPenalty, 2)
  assert.equal(lib.search(query, verifiedAt + day * 90)[0].publishedAt, republished)
  lib.save([{ ...doc, content: '耳机保修五年。' }], true)
  assert.ok(current().freshnessAt! >= now)
  assert.equal(current().verifiedAt, undefined)
  assert.equal(current().freshnessPenalty, 0)
})

test('批量导入和审核按已发布版本计时，改复核周期不改变可信来源，重启仍生效', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const initial = Date.now() - 15 * day
  const id = 'guide'
  const read = async (): Promise<Match> => (await admin.call(search, { query }))[0]
  const entry = async (): Promise<DocumentEntry> => (await admin.call('/knowledge')).tenant[0]
  const approve = async () =>
    admin.call('/knowledge/tenant/publish', { items: [{ id, revision: (await entry()).revision }] })
  const request = { documents: [{ id, ...article, sourceUpdatedAt: initial, reviewAfterDays: 5 }] }
  await admin.call('/knowledge/import', request)
  assert.equal(await read(), undefined)
  await approve()
  const original = await read()
  assert.equal(original.sourceUpdatedAt, initial)
  assert.equal(original.freshnessPenalty, 6)
  await admin.call(tenant + id, { ...article, sourceUpdatedAt: initial, reviewAfterDays: 5 }, 200, 'PUT')
  assert.equal((await entry()).modified, false)
  await admin.call('/knowledge/import', request)
  assert.equal((await entry()).modified, false)
  await admin.call('/knowledge/import', { documents: [{ id, ...article, reviewAfterDays: 10 }] })
  assert.deepEqual(await read(), original)
  assert.equal((await entry()).live?.sourceUpdatedAt, initial)
  await approve()
  const updated = await read()
  assert.equal(updated.sourceUpdatedAt, undefined)
  assert.equal(updated.freshnessAt, initial)
  assert.equal(updated.publishedAt, original.publishedAt)
  assert.equal(updated.freshnessPenalty, 2)
  assert.equal((await entry()).freshnessAt, initial)
  await reopenWorkspace()
  assert.deepEqual(await read(), updated)
})

test('企业和平台同时召回保留本租户优势，不下发新草稿和内部排序参数', async (t) => {
  const { admin, browser } = await environment(t)
  const password = credential()
  await admin.call('/tenants', { name: '耳机服务', slug: 'music', password }, 201)
  const local = browser(false, 'music')
  await local.call('/auth/login', { name: 'admin', password })
  await admin.call(platform + 'headset', { ...article, publish: true }, 200, 'PUT')
  const publicArticle = (await local.call(search, { query }))[0]
  await admin.call(
    platform + 'headset',
    {
      ...article,
      content: '耳机保修测试新草稿',
      reviewAfterDays: 1,
      sourceUpdatedAt: Date.now() - 500 * day,
    },
    200,
    'PUT',
  )
  assert.deepEqual(await local.call(search, { query }), [publicArticle])
  const localArticle = {
    ...article,
    content: '耳机保修两年。',
    sourceUpdatedAt: Date.now() - 365 * day,
    publish: true,
  }
  await local.call(tenant + 'headset', localArticle, 200, 'PUT')
  const results: Match[] = await local.call(search, { query })
  assert.deepEqual(
    results.map((r) => r.scope),
    ['tenant', 'platform'],
  )
  assert.equal(results[0].freshnessPenalty, 6)
  assert.ok(results[0].rankScore! > results[1].rankScore!)
  assert.deepEqual(await admin.call(search, { query }), [publicArticle])
  const guest = browser(true, 'music')
  await guest.call('/auth/guest', {})
  const session = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + session.id + '/messages', { text: query + '多久' })
  const state = await guest.call('/state')
  const reply = state.sessions[0].messages.at(-1)
  assert.equal(reply.text, localArticle.content)
  assert.deepEqual(reply.source, { title: article.title, scope: 'tenant' })
  assert.doesNotMatch(
    JSON.stringify(state),
    /sourceUpdatedAt|reviewAfterDays|freshnessAt|freshnessDays|freshnessPenalty|rankScore/,
  )
})

test('严格拒绝未来和非法日期、周期，失败的导入不会部分保存', async (t) => {
  const { admin } = await environment(t)
  for (const sourceUpdatedAt of [Date.now() + day, 0, -1, '2025-01-01', 12.3, null]) {
    await admin.call(tenant + 'bad', { ...article, sourceUpdatedAt, publish: true }, 400, 'PUT')
  }
  for (const reviewAfterDays of [0, 3651, '90', 1.2, null]) {
    await admin.call(
      '/knowledge/import',
      {
        documents: [
          { id: 'good', ...article },
          { id: 'bad', ...article, reviewAfterDays },
        ],
      },
      400,
    )
  }
  assert.deepEqual((await admin.call('/knowledge')).tenant, [])
  for (const reviewAfterDays of [1, 3650]) {
    await admin.call(tenant + 'ok', { ...article, reviewAfterDays, publish: true }, 200, 'PUT')
    assert.equal((await admin.call(search, { query }))[0].reviewAfterDays, reviewAfterDays)
  }
})

test('同文到期可核验一次，锁、复核周期与审核轨迹跨重启保留，换正文后清除核验', async (t) => {
  const { admin, account, guest, reopenWorkspace } = await environment(t)
  const op = await account('operator')
  const path = tenant + 'check'
  const input = { ...article, sourceUpdatedAt: Date.now() - 8 * day, reviewAfterDays: 7, publish: true }
  const row = async (): Promise<DocumentEntry> => (await admin.call('/knowledge')).tenant[0]
  const hit = async (): Promise<Match> => (await admin.call(search, { query }))[0]
  await admin.call(path, input, 200, 'PUT')
  const original = await row()
  const body = { revision: original.revision }
  const url = path + '/verify'
  await admin.call(url, {}, 400)
  await admin.call(url, { ...body, verifiedAt: 1 }, 400)
  await admin.call(path, { ...input, verifiedAt: 1 }, 400, 'PUT')
  await admin.call('/knowledge/import', { documents: [{ id: 'fake', ...article, verifiedAt: 1 }] }, 400)
  await (await account('agent')).call(url, body, 403)
  assert.equal((await hit()).freshnessPenalty, 2)
  const since = Date.now()
  const { verifiedAt } = await op.call(url, body)
  assert.ok(verifiedAt >= since && verifiedAt <= Date.now())
  await admin.call(url, body, 409)
  const checked = await row()
  assert.notEqual(checked.revision, body.revision)
  assert.equal(checked.publishedAt, original.publishedAt)
  assert.equal(checked.updatedAt, original.updatedAt)
  assert.equal(checked.sourceUpdatedAt, input.sourceUpdatedAt)
  assert.equal(checked.freshnessAt, verifiedAt)
  assert.equal(checked.verifiedAt, verifiedAt)
  await admin.call(url, { revision: checked.revision }, 409)
  assert.equal((await hit()).freshnessPenalty, 0)
  assert.equal((await hit()).verifiedAt, verifiedAt)
  const session = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + session.id + '/messages', { text: query + '多久' })
  const visible = await guest.call('/state')
  assert.equal(visible.sessions[0].messages.at(-1).text, article.content)
  assert.doesNotMatch(
    JSON.stringify(visible),
    /verifiedAt|freshnessAt|freshnessDays|freshnessPenalty|rankScore/,
  )
  await reopenWorkspace()
  assert.deepEqual(await row(), checked)
  assert.equal((await hit()).verifiedAt, verifiedAt)
  const events = (await admin.call('/state')).events.filter(
    (e: { type: string }) => e.type === 'knowledge.verified',
  )
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].data.ids, ['check'])
  await admin.call(path, input, 200, 'PUT')
  assert.equal((await hit()).verifiedAt, verifiedAt)
  const changed = { ...input, content: '耳机保修五年。' }
  await admin.call(path, { ...changed, publish: false }, 200, 'PUT')
  assert.equal((await hit()).verifiedAt, verifiedAt)
  await admin.call(path, changed, 200, 'PUT')
  assert.equal((await hit()).verifiedAt, undefined)
  assert.equal((await hit()).freshnessPenalty, 2)
  await admin.call(url, { revision: checked.revision }, 409)
})

test('核验只允许无待发草稿的到期文档，企业管理员与普通运营不能核验平台知识', async (t) => {
  const { admin, browser, account } = await environment(t)
  const op = await account('operator')
  const path = platform + 'shared'
  const input = { ...article, sourceUpdatedAt: Date.now() - 100 * day }
  const get = async () => ({ revision: (await admin.call('/knowledge')).platform[0].revision })
  await admin.call(path, input, 200, 'PUT')
  await admin.call(path + '/verify', await get(), 409)
  await admin.call(path, { ...input, publish: true }, 200, 'PUT')
  await admin.call(path, { ...input, content: '暂未发布' }, 200, 'PUT')
  await admin.call(path + '/verify', await get(), 409)
  await admin.call(path, input, 200, 'PUT')
  const req = await get()
  const password = credential()
  await admin.call('/tenants', { name: '平台观察', slug: 'watch', password }, 201)
  const peer = browser(false, 'watch')
  await peer.call('/auth/login', { name: 'admin', password })
  await peer.call(path + '/verify', req, 403)
  await op.call(path + '/verify', req, 403)
  assert.equal((await peer.call(search, { query }))[0].freshnessPenalty, 2)
  const result = await admin.call(path + '/verify', req)
  assert.equal((await peer.call(search, { query }))[0].verifiedAt, result.verifiedAt)
})

test('另一连接在取得写锁前改变待审核版本，核验拒绝旧窗口且不触发知识事件', async (t) => {
  const { admin, dir } = await environment(t)
  const id = 'conflict'
  const path = tenant + id
  const doc = { ...article, sourceUpdatedAt: Date.now() - 365 * day }
  await admin.call(path, { ...doc, publish: true }, 200, 'PUT')
  const { revision } = (await admin.call('/knowledge')).tenant[0]
  const file = 'tenant-knowledge.sqlite'
  const peer = new DatabaseSync(join(dir, file))
  t.after(() => peer.close())
  const exec = DatabaseSync.prototype.exec
  let changed = false
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (!changed && sql === 'BEGIN IMMEDIATE' && this.location()?.endsWith('/' + file)) {
      const update = peer.prepare('UPDATE articles SET draft=?,updatedAt=? WHERE id=?')
      assert.equal(
        update.run(JSON.stringify({ id, ...doc, content: '新政策待审核' }), Date.now(), id).changes,
        1,
      )
      changed = true
    }
    return exec.call(this, sql)
  })
  await admin.call(path + '/verify', { revision }, 409)
  assert.equal(changed, true)
  assert.equal(peer.prepare('SELECT verifiedAt FROM articles WHERE id=?').get(id)?.verifiedAt, null)
  const [match] = await admin.call(search, { query })
  assert.equal(match.freshnessPenalty, 6)
  assert.equal(match.passage, article.content)
  assert.ok(
    !(await admin.call('/state')).events.some((e: { type: string }) => e.type === 'knowledge.verified'),
  )
})
