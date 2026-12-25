import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeIndex } from '../server/knowledgeIndex.ts'
import type { Article } from '../knowledge.ts'

test('发布索引的前五篇保持稳定次序，每篇只取最佳段落，撤回和新发布即时替换', () => {
  const index = makeIndex('tenant')
  const publish = (id: string, content: string, freshnessAt = 0) => {
    const doc: Article = { id, title: '售后', keywords: ['耳机保修'], content, reviewAfterDays: 1 }
    index.index('entity' + id, doc, { freshnessAt, publishedAt: 0, liveRevision: 'rev' + id })
  }
  for (const id of 'kcdgfjeihba') publish(id, '普通段落')
  assert.deepEqual(
    index.search('耳机保修', 0).map((m) => m.id),
    ['a', 'b', 'c', 'd', 'e'],
  )
  publish('k', '普通段落\n\n耳机保修一年\n\n耳机保修两年')
  const hits = index.search('耳机保修', 0)
  assert.deepEqual(
    hits.map((m) => m.id),
    ['k', 'a', 'b', 'c', 'd'],
  )
  assert.equal(hits[0].passage, '耳机保修一年')
  index.index('entityk')
  assert.equal(index.isCurrent('entityk', 'revk', 0), false)
  publish('j', '普通段落', 86400000)
  assert.deepEqual(
    index.search('耳机保修', 86400000).map((m) => m.id),
    ['j', 'a', 'b', 'c', 'd'],
  )
})

test('即使名额已满仍计算暂停说明，跨字段不能拼出虚假的短语', () => {
  const index = makeIndex('platform')
  for (let i = 0; i < 9; i++)
    index.index(
      'doc' + i,
      {
        id: 'doc' + i,
        title: '手机保修',
        keywords: ['耳机'],
        content: '保修一年',
        pauseWhenDue: i === 8,
        reviewAfterDays: 1,
      },
      { freshnessAt: 0, publishedAt: 0 },
    )
  const paused = new Map()
  assert.equal(index.search('手机保修', 86400000, paused).length, 5)
  assert.deepEqual([...paused.keys()], ['platform/doc8'])
  assert.deepEqual(index.search('修耳', 0), [])
})

test('含有到期暂停策略的知识库不能在完整校验前朗读，撤回最后一份后才恢复', () => {
  const index = makeIndex('tenant')
  assert.equal(index.unrestricted(), true)
  for (const id of ['a', 'b'])
    index.index(
      id,
      { id, title: '售后', keywords: [], content: '受限内容', pauseWhenDue: true },
      { freshnessAt: Date.now(), publishedAt: 0 },
    )
  assert.equal(index.unrestricted(), false)
  index.index('a')
  assert.equal(index.unrestricted(), false)
  index.index('b')
  assert.equal(index.unrestricted(), true)
})

test('长标题不屏蔽短关键词，仅去掉语气或结构词后连续的标签也保留短语分', () => {
  const index = makeIndex('tenant')
  const publish = (keywords: string[]) =>
    index.index(
      'audio',
      { id: 'audio', title: '耳机保修期限和退货服务说明', keywords, content: '耳机保修一年。' },
      { publishedAt: 0, freshnessAt: 0 },
    )
  publish(['耳机保修', '耳机保修适用范围及期限'])
  for (const mode of ['hybrid', 'lexical'] as const) {
    const read = (q: string) => index.search(q, 0, undefined, mode)
    const direct = read('耳机保修')
    assert.equal(direct.length, 1)
    assert.equal(direct[0].score, 100)
    assert.deepEqual(read('耳机的保修'), direct)
    assert.deepEqual(read('请问耳机的保修多久'), direct)
    assert.deepEqual(read('耳机保修期限和退货服务说明')[0].id, 'audio')
  }
  publish(['耳机保修适用范围及期限'])
  assert.equal(index.search('耳机保修', 0)[0].score, 70)
})
