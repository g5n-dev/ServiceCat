import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Match } from '../knowledge.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { library } from '../server/knowledgeLibrary.ts'

const pub = { publishedAt: 1, freshnessAt: 1, liveRevision: 'live' }
const doc = (content: string) => ({ id: 'd', title: '办理手册', keywords: ['在线办理'], content })
function verify(hit: Match, content: string) {
  const position = hit.location
  assert.ok(position)
  assert.equal(content.slice(position.start, position.end), hit.passage)
  assert.ok(position.start >= 0 && position.end <= content.length && hit.passage.length <= 680)
  return position
}

test('标题层次与正文位置来自同一段发布原文，换行、代码示例和多字节字符不干扰坐标', () => {
  const index = makeIndex('tenant')
  const content = [
    '  # 🔊 售后  #\r\n## 配送',
    '~~~md\r\n# 示例标题\r\n~~~',
    '### 包裹',
    '  海岛运送时效为七天。  ',
    '## 发票',
    '电子发票支持冲红。',
  ].join('\r\n \t\r\n')
  index.index('k', doc(content), pub)
  const [hit] = index.search('海岛运送时效', 1)
  const position = verify(hit, content)
  assert.equal(hit.passage, '海岛运送时效为七天。')
  assert.equal(position.start, content.indexOf(hit.passage))
  assert.equal(position.paragraph, 4)
  assert.equal(position.partial, false)
  assert.deepEqual(position.headings, ['🔊 售后', '配送', '包裹'])
  position.headings.reverse()
  assert.deepEqual(index.search('海岛运送时效', 1)[0].location?.headings, ['🔊 售后', '配送', '包裹'])
  const other = verify(index.search('电子发票支持冲红', 1)[0], content)
  assert.deepEqual(other.headings, ['🔊 售后', '发票'])
  assert.equal(other.paragraph, 6)
})

test('纯文本章节、标题下划线与超长题头有界，重建后不继承原目录', () => {
  const index = makeIndex('tenant')
  for (const [intro, expected] of [
    ['第一章 售后\n第二节 寄件', ['第一章 售后', '第二节 寄件']],
    ['售后\n===\n寄件\n---', ['售后', '寄件']],
    ['【寄件】', ['寄件']],
    ['# ' + '题'.repeat(95) + '📦' + '长'.repeat(1000), ['题'.repeat(95)]],
    ['第一段正文', []],
  ] as const) {
    const content = intro + '\n\n   海外寄件说明。 '
    index.index('k', doc(content), pub)
    const point = verify(index.search('海外寄件说明', 1)[0], content)
    assert.deepEqual(point.headings, expected)
    assert.equal(point.paragraph, 2)
  }
})

test('向量和图谱换段时同时更换坐标，别名保留原有段落排序', () => {
  const index = makeIndex('tenant', {
    version: 1,
    threshold: 0.95,
    vectors: { 办理手册: [1, 0], 自取地点: [1, 0] },
  })
  const content = '# 交付\n\n在线办理需登录。\n\n## 物流\n\n自取地点为园区北门。'
  index.index('k', doc(content), pub)
  for (const mode of ['semantic', { ids: ['k'] }] as const) {
    const [hit] = index.search('自取地点', 1, undefined, mode)
    assert.equal(hit.passage, '自取地点为园区北门。')
    assert.deepEqual(verify(hit, content).headings, ['交付', '物流'])
    assert.equal(hit.location?.paragraph, 4)
  }
  const [alias] = index.search('在线办理', 1, undefined, 'alias')
  assert.equal(alias.passage, '在线办理需登录。')
  assert.equal(verify(alias, content).paragraph, 2)
})

test('截在半句、金额或代理对中间的窗口保守标记，整句边界仍可使用', () => {
  const index = makeIndex('tenant')
  function locate(content: string, query = '补卡手续') {
    index.index('k', doc(content), pub)
    const [hit] = index.search(query, 1)
    assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(hit.passage))
    return verify(hit, content)
  }
  const begin = '补卡手续' + '需'.repeat(675)
  assert.equal(locate(begin + '。后续条件。').partial, false)
  assert.equal(locate(begin + '，后续条件。').partial, true)
  assert.equal(locate(begin.slice(0, -1) + '3.14 元。').partial, true)
  assert.equal(locate(begin + '💰支付。').end, 679)
  const end = '后'.repeat(85) + '补卡手续。'
  assert.equal(locate('前'.repeat(619) + '。' + end).partial, false)
  assert.equal(locate('前'.repeat(619) + '！' + end).start, 620)
  assert.equal(locate('前'.repeat(619) + '💰' + end).partial, true)
  assert.equal(locate('前'.repeat(619) + '💰' + end).paragraph, 1)
})

test('跨连接草稿、重发、暂停、撤回的证据边界与发布版本一致', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-location-'))
  const writer = library(dir, 'tenant'),
    reader = library(dir, 'tenant')
  t.after(() => {
    reader.close()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = doc('# 已发布\n\n自助申请补贴。')
  const changed = { ...doc('# 新目录\n\n## 入口\n\n自助申请补贴。'), pauseWhenDue: true, reviewAfterDays: 1 }
  writer.save([first], true)
  writer.save([changed], false)
  const read = () => reader.search('自助申请补贴')[0]
  const previous = read()
  assert.deepEqual(verify(previous, first.content).headings, ['已发布'])
  writer.save([changed], true)
  const current = read()
  assert.notEqual(previous.liveRevision, current.liveRevision)
  assert.deepEqual(verify(current, changed.content).headings, ['新目录', '入口'])
  const paused = new Map()
  assert.deepEqual(reader.search('自助申请补贴', Date.now() + 2 * 86400000, paused), [])
  assert.equal(paused.size, 1)
  assert.doesNotMatch(JSON.stringify([...paused.values()]), /新目录|入口|自助申请|location/)
  writer.remove('d', false)
  assert.equal(read(), undefined)
})

test('同一窗口跨适用范围或标题被截短时不能当作完整独立证据', () => {
  const index = makeIndex('tenant')
  for (const content of [
    '# 会员\n享受积分。\n# 非会员\n不享受积分。',
    '# ' + '标题'.repeat(51) + '\n\n享受积分。',
  ]) {
    index.index('k', doc(content), pub)
    const hit = index.search('享受积分', 1)[0]
    assert.equal(verify(hit, content).partial, true)
  }
})
