import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { library } from '../server/knowledge.ts'
import { environment } from './httpFixture.ts'
import type { SearchExplanation } from '../knowledge.ts'

const day = 86400000
const query = '松林耳机保修'
const article = { id: 'policy', title: query, content: query + '三年。', keywords: [query] }
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-pause-'))
  let lib = library(dir, 'tenant')
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    lib,
    reopen() {
      lib.close()
      lib = library(dir, 'tenant')
      return lib
    },
  }
}

test('只暂停显式开启的已到期文档，精确到毫秒，复核续期后再次按期暂停', (t) => {
  const { lib, reopen } = setup(t)
  const now = Date.now()
  const sourceUpdatedAt = now - day * 7
  lib.save([{ ...article, sourceUpdatedAt, reviewAfterDays: 7, pauseWhenDue: true }], true)
  const first = lib.search(query, now - 1)[0]
  assert.equal(first.freshnessDays, 6)
  assert.deepEqual(lib.search(query, now), [])
  const row = lib.list(true)[0]
  assert.equal(row.modified, false)
  assert.ok(row.publishedAt)
  const verified = lib.verify(article.id, row.revision!)
  assert.ok(verified)
  const next = reopen()
  assert.equal(next.search(query, verified + day * 7 - 1)[0].liveRevision, first.liveRevision)
  assert.deepEqual(next.search(query, verified + day * 7), [])
})

test('暂停先于每库前五条截断，重发同文及撤回再发布不会解封', (t) => {
  const { lib } = setup(t)
  const now = Date.now()
  const paused = Array.from({ length: 7 }, (_, n) => ({
    ...article,
    id: 'a' + n,
    sourceUpdatedAt: now - 90 * day,
    pauseWhenDue: true,
  }))
  const usable = Array.from({ length: 6 }, (_, n) => ({
    ...article,
    id: 'z' + n,
    sourceUpdatedAt: now - 180 * day,
  }))
  lib.save([...paused, ...usable], true)
  assert.deepEqual(
    lib.search(query, now).map((m) => m.id),
    usable.slice(0, 5).map((m) => m.id),
  )
  lib.remove('a0', true)
  lib.save([{ ...paused[0], sourceUpdatedAt: now }], true)
  assert.deepEqual(
    lib.search(query, now).map((m) => m.id),
    usable.slice(0, 5).map((m) => m.id),
  )
  lib.save([{ ...paused[0], sourceUpdatedAt: now, content: query + '一年。' }], true)
  assert.equal(lib.search(query)[0].id, 'a0')
})

test('解释只统计符合相关性门槛的暂停文档，分段去重，跨库同号各计一份，最多列出八份', async (t) => {
  const { admin } = await environment(t)
  const sourceUpdatedAt = Date.now() - 120 * day
  const prior = {
    title: query,
    content: (query + '一年。\n\n').repeat(5),
    keywords: [query],
    pauseWhenDue: true,
    sourceUpdatedAt,
    publish: true,
  }
  for (const scope of ['tenant', 'platform']) {
    const save = (id: string, doc: object) =>
      admin.call('/knowledge/' + scope + '/documents/' + id, doc, 200, 'PUT')
    for (let i = 0; i < 6; i++) await save('doc' + i, prior)
    await save('other', { ...prior, title: '蓝莓糕点', keywords: [], content: '蓝莓糕点三天送达' })
    await save('current', { ...prior, pauseWhenDue: false })
  }
  const result: SearchExplanation = await admin.call('/knowledge/search', { query, explain: true })
  assert.deepEqual(result.hits, await admin.call('/knowledge/search', { query }))
  assert.equal(result.hits.length, 2)
  assert.equal(result.pausedCount, 12)
  assert.equal(result.paused.length, 8)
  assert.equal(new Set(result.paused.map((x) => x.scope + '/' + x.id)).size, 8)
  for (const x of result.paused) {
    assert.match(x.id, /^doc[0-5]$/)
    assert.equal(x.freshnessDays, 120)
    assert.equal(x.freshnessAt, sourceUpdatedAt)
    assert.equal(x.reviewAfterDays, 90)
    assert.equal('passage' in x, false)
  }
  assert.deepEqual((await admin.call('/knowledge/search', { query: '本月营收', explain: true })).paused, [])
  await admin.call('/knowledge/search', { query, explain: 'false' }, 400)
})

for (const scope of ['tenant', 'platform'] as const)
  test(scope + ' 同库另一连接改变生效策略、复核、撤回或重建后，已打开的索引不再引用旧版', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-publication-'))
    const writer = library(dir, scope)
    const prior = { ...article, reviewAfterDays: 5, sourceUpdatedAt: Date.now() - 7 * day }
    writer.save([prior], true)
    const reader = library(dir, scope)
    t.after(() => {
      reader.close()
      writer.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const original = reader.search(query)[0]
    assert.ok(original)
    writer.save([{ ...prior, pauseWhenDue: true }], false)
    assert.deepEqual(reader.search(query), [original])
    const [review] = writer.list(true)
    assert.ok(writer.release([{ id: article.id, revision: review.revision! }]))
    assert.equal(reader.list(false)[0].liveRevision, original.liveRevision)
    assert.deepEqual(reader.search(query), [])
    const [published] = writer.list(true)
    const verified = writer.verify(article.id, published.revision!)
    assert.ok(verified)
    assert.equal(reader.search(query)[0].verifiedAt, verified)
    writer.remove(article.id, true)
    assert.deepEqual(reader.search(query), [])
    writer.save([{ ...article, content: query + '一年。' }], true)
    const restored = reader.search(query)[0]
    assert.equal(restored.passage, query + '一年。')
    assert.notEqual(restored.liveRevision, original.liveRevision)
    writer.remove(article.id, false)
    writer.save([article], true)
    assert.notEqual(reader.search(query)[0].entityId, original.entityId)
    writer.remove(article.id, false)
    assert.deepEqual(reader.search(query), [])
    reader.save([article], true)
    assert.equal(writer.search(query)[0].passage, article.content)
  })

test('暂停原句以整篇句界为准，保留数字、小数、条件、型号和相邻说明', (t) => {
  const { lib } = setup(t)
  const now = Date.now()
  const due = { sourceUpdatedAt: now - 7 * day, reviewAfterDays: 7, pauseWhenDue: true }
  const crossing = '耳机' + '故障保修'.repeat(24) + '一年'
  const content =
    '甲'.repeat(609) +
    '。' +
    crossing +
    '。X-1 耳机保修期一年。运费9.90元。Free delivery starts at $9.90. Other fees apply.\n会员免邮。'
  const filter = (text: string, at = now) => lib.promptFilter().filterCopies(text, at)
  lib.save([{ ...article, content, ...due }], true)
  for (const sentence of [
    crossing + '。',
    'X-1 耳机保修期一年。',
    '您好，Ｘ-１ 耳机质保时长为12个月!',
    '运费 ９.９０ 元！',
    'Free delivery starts at $9.90.',
  ]) {
    assert.equal(filter(sentence, now - 1), sentence)
    assert.equal(filter(sentence), '', sentence)
  }
  for (const sentence of [
    'X1 耳机保修一年。',
    'X-1 耳机质保期为2年。',
    '运费990元。',
    'Free delivery starts at $990.',
    '非会员免邮。',
    '耳机保修期一年。',
    'X-1 耳机保修一年，但需先登记。',
  ]) {
    assert.equal(filter(sentence), sentence)
  }
  assert.equal(filter('无需登记。会员免邮。欢迎咨询！'), '无需登记。欢迎咨询！')
  assert.equal(filter('Free delivery starts at $9.90. Still here.').trim(), 'Still here.')
  lib.save([{ ...article, id: 'second', content: '会员免邮。', ...due }], true)
  lib.remove(article.id, true)
  assert.equal(filter('会员免邮。'), '')
  assert.equal(filter(crossing + '。'), crossing + '。')
  lib.remove('second', false)
  assert.equal(filter('会员免邮。'), '会员免邮。')
})
