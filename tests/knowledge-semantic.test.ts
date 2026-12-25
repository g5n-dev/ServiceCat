import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { SearchExplanation, Match } from '../knowledge.ts'
import { library } from '../server/knowledgeLibrary.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { resolveAnswer, unconfirmedAnswer } from '../server/knowledgeQuery.ts'
import { semanticIndex } from '../server/knowledgeEmbedding.ts'
import { environment } from './httpFixture.ts'

const pub = { publishedAt: 100, freshnessAt: 100, liveRevision: 'r1' }
const doc = (id: string, title: string, content = '读到这句话才算命中。') => ({
  id,
  title,
  content,
  keywords: [],
})
const pairs = [
  ['耳机保修期限', '请问耳机质保多长时间'],
  ['手机保修期限', '手机坏了能免费修多久'],
  ['退货运费', '寄回去快递费谁付'],
  ['退款到账时间', '钱多久退回卡里'],
  ['发货时间', '什么时候寄出'],
  ['配送时效', '快递几天能到'],
  ['客服电话', '人工热线号码'],
  ['积分有效期', '攒的分什么时候失效'],
  ['重置密码', '登录口令忘了'],
]
test('本地向量在无词法证据时召回改写，保留产品、型号、会员条件和否定范围', () => {
  const index = makeIndex('tenant')
  for (const [id] of pairs) index.index(id, doc(id, id), pub)
  for (const [id, q] of pairs) {
    assert.deepEqual(index.search(q, 100, undefined, 'lexical'), [], q)
    const [hit] = index.search(q, 100)
    assert.equal(hit?.id, id, q)
    assert.equal(hit.semantic?.model, 'local')
    assert.ok(hit.semantic.cosine >= 0.92)
    assert.equal(hit.liveRevision, 'r1')
  }
  for (const q of [
    '手表质保多长时间',
    '会员钱多久退回卡里',
    'X300耳机质保多长时间',
    '未开通人工热线号码',
    '我不想问什么时候寄出',
    '登录',
    '想要',
    '谁承担',
    '多少天',
    '免费',
    '快递费',
  ])
    assert.deepEqual(index.search(q, 100), [], q)
  assert.equal(index.search('不是问什么时候寄出，我想问登录口令忘了', 100)[0]?.id, '重置密码')
})
test('真实访客的改写经授权知识任务返回可追溯段落，不用草稿、不跨越直接暂停项', async (t) => {
  const { admin, guest } = await environment(t)
  const query = '登录口令忘了'
  const path = '/knowledge/tenant/documents/password'
  const article = { title: '重置密码', content: '在设置页选择账户恢复。', keywords: [] }
  await admin.call(path, { ...article, publish: true }, 200, 'PUT')
  const search = (): Promise<SearchExplanation> => admin.call('/knowledge/search', { query, explain: true })
  const lookup = await search()
  assert.deepEqual(lookup.semanticStatus, { tenant: 'local', platform: 'local' })
  assert.equal(lookup.hits[0].semantic?.model, 'local')
  const [current] = (await admin.call('/knowledge')).tenant
  await admin.call(
    path,
    { ...article, content: '草稿不应对外开放。', revision: current.revision },
    200,
    'PUT',
  )
  const { id } = await guest.call('/sessions', {}, 201)
  const ask = async () => {
    await guest.call('/sessions/' + id + '/messages', { text: query })
    return (await guest.call('/state')).sessions[0].messages.at(-1)
  }
  const reply = await ask()
  assert.equal(reply.text, article.content)
  assert.equal(reply.source?.scope, 'tenant')
  const record = (await admin.call('/state')).tasks[0]
  assert.equal(record.capabilityId, 'knowledge.query')
  assert.equal(record.result.documentRevision, lookup.hits[0].liveRevision)
  assert.deepEqual(record.result.semantic, lookup.hits[0].semantic)
  const direct = '/knowledge/platform/documents/direct'
  const source = { title: query, keywords: [], content: '平台直达版本。', publish: true }
  await admin.call(direct, source, 200, 'PUT')
  const { hits } = await search()
  assert.equal(hits.length, 1)
  assert.equal(hits[0].scope, 'platform')
  assert.equal(hits[0].semantic, undefined)
  const [platform] = (await admin.call('/knowledge')).platform
  await admin.call(
    direct,
    {
      ...source,
      content: '旧版，禁止投递。',
      revision: platform.revision,
      reviewAfterDays: 1,
      pauseWhenDue: true,
      sourceUpdatedAt: Date.now() - 2 * 86400000,
    },
    200,
    'PUT',
  )
  const paused = await search()
  assert.equal(paused.hits.length, 0)
  assert.equal(paused.pausedCount, 1)
  assert.equal(JSON.stringify(paused).includes('禁止投递'), false)
  assert.deepEqual(await admin.call('/knowledge/search', { query }), [])
  assert.doesNotMatch((await ask()).text, /账户恢复|禁止投递/)
})
test('同义召回跟随另一连接的发布、替换、撤回和复核，按请求时钟排除暂停正文', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-recall-'))
  const a = library(dir, 'tenant'),
    b = library(dir, 'tenant')
  t.after(() => {
    b.close()
    a.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const query = '寄回去快递费谁付'
  const paused = new Map()
  const old = Date.now() - 2 * 86400000
  a.save(
    [
      {
        ...doc('return', '退货运费', '旧政策不应泄露。'),
        sourceUpdatedAt: old,
        pauseWhenDue: true,
        reviewAfterDays: 1,
      },
    ],
    true,
  )
  assert.equal(b.search(query, old)[0]?.semantic?.model, 'local')
  assert.deepEqual(b.search(query, old + 86400000, paused), [])
  assert.equal(paused.size, 1)
  assert.equal(JSON.stringify([...paused.values()]).includes('旧政策'), false)
  const verified = a.verify('return', a.list(true)[0].revision!)
  assert.ok(verified)
  const hit = b.search(query, verified)[0]
  assert.equal(hit.passage, '旧政策不应泄露。')
  a.save([doc('return', '配送时效')], true)
  assert.deepEqual(b.search(query), [])
  assert.equal(b.search('快递几天能到')[0]?.id, 'return')
  a.remove('return', true)
  assert.deepEqual(b.search('快递几天能到'), [])
  a.save([doc('another', '退货运费')], true)
  assert.equal(b.search(query)[0]?.id, 'another')
  a.remove('another', false)
  assert.deepEqual(b.search(query), [])
})
test('私有词向量按库装载，坏包不借别人的向量，词法路径仍可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-vectors-'))
  const file = join(dir, 'tenant-knowledge-vectors.json')
  const pack = {
    version: 1,
    threshold: 0.95,
    vectors: { 出港: [1, 0], 离岸: [0.99, 0.01], 进港: [0, 1], 到港: [0.92, 0.5] },
  }
  writeFileSync(file, JSON.stringify(pack))
  const tenant = library(dir, 'tenant'),
    platform = library(dir, 'platform')
  t.after(() => {
    tenant.close()
    platform.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const db of [tenant, platform]) db.save([doc('boat', '出港'), doc('other', '进港')], true)
  const hits: Match[] = tenant.search('离岸')
  assert.deepEqual(
    hits.map((h) => h.id),
    ['boat'],
  )
  assert.equal(hits[0].semantic?.model, 'private')
  assert.deepEqual(tenant.search('到港'), [])
  assert.deepEqual(platform.search('离岸'), [])
  for (const invalid of [
    '{',
    JSON.stringify({ ...pack, vectors: { 出港: [1, 0], 离岸: [1] } }),
    JSON.stringify({ ...pack, threshold: 0.1 }),
  ]) {
    writeFileSync(file, invalid)
    const invalidDb = library(dir, 'tenant')
    try {
      assert.equal(invalidDb.semanticStatus(), 'unavailable')
      assert.deepEqual(invalidDb.search('离岸'), [])
      assert.equal(invalidDb.search('出港')[0]?.id, 'boat')
    } finally {
      invalidDb.close()
    }
  }
})
test('多个标签和文章复用一个词向量，移除一篇不影响另一篇', () => {
  const index = semanticIndex<string>()
  index.add('a', ['重置密码', '密码找回'])
  index.add('b', ['重置密码'])
  assert.equal(index.search('登录口令忘了').size, 2)
  index.remove('a', ['重置密码', '密码找回'])
  assert.deepEqual([...index.search('登录口令忘了').keys()], ['b'])
  index.remove('b', ['重置密码'])
  assert.equal(index.ready(), false)
})

test('两个语义近邻正文不一致时只给运营看候选，不把任意一篇当成确定答案', async (t) => {
  const { admin, guest } = await environment(t)
  for (const [id, title, content] of [
    ['one', '重置密码', '发送短信验证码。'],
    ['two', '密码找回', '必须本人持证到店。'],
  ]) {
    await admin.call(
      '/knowledge/tenant/documents/' + id,
      { title, content, keywords: [], publish: true },
      200,
      'PUT',
    )
  }
  const query = '登录口令忘了'
  const review: SearchExplanation = await admin.call('/knowledge/search', { query, explain: true })
  assert.equal(review.hits.length, 2)
  assert.equal(review.semanticReview, true)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: query })
  assert.equal((await guest.call('/state')).sessions[0].messages.at(-1).text, unconfirmedAnswer)
  assert.equal((await admin.call('/state')).tasks.length, 0)
})
test('运营降低检索阈值只拓展候选，不放宽访客自动答复阈值', () => {
  const index = makeIndex('tenant', {
    version: 1,
    threshold: 0.65,
    vectors: { 出港: [1, 0], 开船: [0.8, 0.6] },
  })
  index.index('a', doc('a', '出港'), pub)
  assert.equal(index.search('开船').length, 1)
  const decision = resolveAnswer(index.search, '开船')
  assert.equal(decision.needsReview, true)
  assert.equal(decision.hit, undefined)
  const off = makeIndex('tenant', { enabled: false })
  off.index('b', doc('b', '重置密码'), pub)
  assert.equal(off.semanticStatus(), 'disabled')
  assert.deepEqual(off.search('登录口令忘了'), [])
  assert.equal(off.search('重置密码')[0].id, 'b')
})

test('更换私有向量包并重启后，旧的检索解释失效，即使线上文档未改动', async (t) => {
  const { dir, admin, reopenWorkspace } = await environment(t)
  const read = async () => (await admin.call('/knowledge')).indexVersion
  const before = await read()
  writeFileSync(join(dir, 'tenant-knowledge-vectors.json'), JSON.stringify({ enabled: false }))
  assert.equal(await read(), before)
  await reopenWorkspace()
  const after = await read()
  assert.notEqual(after, before)
  const review: SearchExplanation = await admin.call('/knowledge/search', {
    query: '登录口令忘了',
    explain: true,
  })
  assert.equal(review.semanticStatus?.tenant, 'disabled')
  assert.equal(review.indexVersion, after)
})
