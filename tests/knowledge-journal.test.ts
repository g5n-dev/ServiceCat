import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { test } from 'node:test'
import { library } from '../server/knowledge.ts'
import { credential, environment } from './httpFixture.ts'

const title = '半月耳机保修'
const sample = { id: 'warranty', title, keywords: [title], content: title + '一年。' }
test('另一连接保存草稿、发布单篇和撤回，读端不重新遍历整库', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-journal-'))
  const reader = library(dir, 'tenant')
  const writer = library(dir, 'tenant')
  t.after(() => {
    reader.close()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const original = StatementSync.prototype.iterate
  let scans = 0
  t.mock.method(StatementSync.prototype, 'iterate', function (this: StatementSync, ...args: unknown[]) {
    if (/FROM articles WHERE live IS NOT NULL ORDER BY/i.test(this.sourceSQL)) scans++
    return Reflect.apply(original, this, args)
  })
  writer.save([sample], false)
  assert.deepEqual(reader.search(title), [])
  writer.save([sample], true)
  assert.equal(reader.search(title)[0].passage, sample.content)
  writer.remove(sample.id, true)
  assert.deepEqual(reader.search(title), [])
  assert.equal(scans, 0)
})

test('检索解释和列表共享生效版本标记，草稿不影响，发布、复核和撤回都能使空结果失效', async (t) => {
  const { admin } = await environment(t)
  const url = '/knowledge/tenant/documents/' + sample.id
  const version = async () => {
    const list = await admin.call('/knowledge')
    const result = await admin.call('/knowledge/search', { query: '未命中的蓝莓糕点', explain: true })
    assert.deepEqual(result.hits, [])
    assert.match(list.indexVersion, /^[a-f0-9]{64}$/)
    assert.equal(list.indexVersion, result.indexVersion)
    return list.indexVersion
  }
  const a = await version()
  const data = {
    title,
    content: sample.content,
    pauseWhenDue: true,
    sourceUpdatedAt: Date.now() - 120 * 86400000,
  }
  await admin.call(url, data, 200, 'PUT')
  assert.equal(await version(), a)
  await admin.call(url, { ...data, publish: true }, 200, 'PUT')
  const b = await version()
  const [item] = (await admin.call('/knowledge')).tenant
  await admin.call(url + '/verify', { revision: item.revision })
  const c = await version()
  await admin.call(url + '/withdraw', {})
  const d = await version()
  assert.equal(new Set([a, b, c, d]).size, 4)
})

test('变更窗口最多保留 512 个内部标识，不复制原文或业务编号，失败事务不占序号', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-bounded-'))
  const writer = library(dir, 'platform')
  t.after(() => {
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const read = writer.db.prepare('SELECT * FROM article_changes ORDER BY seq')
  writer.save(
    Array.from({ length: 520 }, (_, n) => ({ ...sample, id: 'private-code-' + n })),
    true,
  )
  const rows = read.all()
  assert.equal(rows.length, 512)
  assert.deepEqual(Object.keys(rows[0]), ['seq', 'entity'])
  for (const row of rows) assert.match(String(row.entity), /^[0-9a-f]{32}$/)
  assert.doesNotMatch(JSON.stringify(rows), /private-code|半月耳机/)
  const current = writer.indexVersion
  const [a, b] = writer.list(true)
  writer.save(
    [a, b].map((doc) => ({ ...doc, content: '尚未审核' })),
    false,
  )
  assert.deepEqual(read.all(), rows)
  const [da, db] = writer.list(true).filter((x) => x.modified)
  assert.equal(
    writer.release([
      { id: da.id, revision: da.revision! },
      { id: db.id, revision: '0'.repeat(64) },
    ]),
    false,
  )
  assert.deepEqual(read.all(), rows)
  assert.equal(writer.release([{ id: da.id, revision: da.revision! }]), true)
  assert.equal(writer.indexVersion, current + 1)
  assert.equal(read.all().length, 512)
  assert.throws(() => writer.db.prepare('INSERT INTO article_changes(entity) VALUES(?)').run('private-code'))
  assert.equal(read.all().length, 512)
})

test('平台私人草稿不改变租户检索标记，发布影响所有租户，企业发布仅影响本库', async (t) => {
  const { admin, browser } = await environment(t)
  const password = credential()
  await admin.call('/tenants', { slug: 'pine', name: '青松', password }, 201)
  const other = browser(false, 'pine')
  await other.call('/auth/login', { name: 'admin', password })
  const versions = async () =>
    Promise.all(
      [admin, other].map(async (user) => {
        const view = await user.call('/knowledge')
        const explained = await user.call('/knowledge/search', { query: title, explain: true })
        assert.equal(view.indexVersion, explained.indexVersion)
        return view.indexVersion
      }),
    )
  const save = (scope: string, publish: boolean, content = sample.content) =>
    admin.call(
      '/knowledge/' + scope + '/documents/same',
      { title, content, keywords: [title], publish },
      200,
      'PUT',
    )
  const initial = await versions()
  assert.notEqual(initial[0], initial[1])
  await save('platform', false)
  assert.deepEqual(await versions(), initial)
  await save('platform', true)
  const shared = await versions()
  assert.ok(shared.every((v, i) => v !== initial[i]))
  await save('platform', false, '仅平台管理员的修订草稿')
  assert.deepEqual(await versions(), shared)
  await save('tenant', true)
  const local = await versions()
  assert.notEqual(local[0], shared[0])
  assert.equal(local[1], shared[1])
})

test('同篇复核超过窗口后仍只读取变更正文，包含窗口外的政策更新与撤回', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-overflow-'))
  const writer = library(dir, 'tenant')
  const now = Date.now()
  const expired = { ...sample, sourceUpdatedAt: now - 120 * 86400000 }
  const churn = { ...sample, id: 'churn', title: '航班动态', keywords: [], content: '航班动态见公告。' }
  const withdrawn = { ...churn, id: 'obsolete', title: '银杏礼包', content: '银杏礼包已发放。' }
  writer.save(
    [
      expired,
      churn,
      withdrawn,
      ...Array.from({ length: 40 }, (_, i) => ({
        ...churn,
        id: 'stable' + i,
        title: '普通资料' + i,
        content: '稳定正文无需重复传输',
      })),
    ],
    true,
  )
  const reader = library(dir, 'tenant')
  t.after(() => {
    reader.close()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const original = reader.search(title)[0]
  assert.ok(reader.search(withdrawn.title).length)
  writer.save([{ ...expired, pauseWhenDue: true }], true)
  writer.remove(withdrawn.id, true)
  writer.db.exec('BEGIN')
  const touch = writer.db.prepare('UPDATE articles SET verifiedAt=? WHERE id=?')
  for (let n = 0; n < 513; n++) touch.run(now - 513 + n, churn.id)
  writer.db.exec('COMMIT')
  const iterate = StatementSync.prototype.iterate
  const reads: string[] = []
  t.mock.method(StatementSync.prototype, 'iterate', function* (this: StatementSync, ...args: unknown[]) {
    for (const row of Reflect.apply(iterate, this, args) as Iterable<Record<string, unknown>>) {
      if (row.live) reads.push(String(row.id))
      yield row
    }
  })
  assert.deepEqual(reader.search(title), [])
  assert.deepEqual(reader.search(withdrawn.title), [])
  assert.equal(reader.search(churn.title)[0].verifiedAt, now - 1)
  assert.ok(reader.search('普通资料').length)
  assert.deepEqual(reads.sort(), ['churn', sample.id].sort())
  writer.save([{ ...expired, pauseWhenDue: false }], true)
  assert.equal(reader.search(title)[0].liveRevision, original.liveRevision)
})
