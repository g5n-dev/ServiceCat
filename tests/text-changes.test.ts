import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changedText } from '../web/textChanges.ts'

function changes(before: string, after: string) {
  const parts = changedText(before, after)
  assert.equal(parts.map((p) => p.before).join(''), before)
  assert.equal(parts.map((p) => p.after).join(''), after)
  return parts.filter((p) => p.before !== p.after)
}

test('差异标记 · 多段改动保留中间的相同文字，增删不会多出空高亮', () => {
  assert.deepEqual(changes('发货后 3 天内到达，运费 8 元。', '发货后 5 天内到达，运费 0 元。'), [
    { before: '3', after: '5' },
    { before: '8', after: '0' },
  ])
  assert.deepEqual(changes('请确认', '请先确认'), [{ before: '', after: '先' }])
  assert.deepEqual(changes('A\r\nB', 'AB'), [{ before: '\r\n', after: '' }])
  assert.deepEqual(changes(' A  B ', ' A  B '), [])
  assert.deepEqual(changes('', ''), [])
})

test('差异标记 · 保留完整表情、组合字符和原始空白，特殊字符按原文处理', () => {
  assert.deepEqual(changes('👩🏽‍💻 e\u0301 <b>', '👨🏽‍💻 e <i>'), [
    { before: '👩🏽‍💻', after: '👨🏽‍💻' },
    { before: 'e\u0301', after: 'e' },
    { before: 'b', after: 'i' },
  ])
})

test('差异标记 · 长提示词与高频交替改动限制工作量和标记数量', () => {
  const prefix = '头部'.repeat(12000)
  const suffix = '正文'.repeat(12000)
  assert.deepEqual(changes(prefix + '甲' + suffix, prefix + '乙' + suffix), [{ before: '甲', after: '乙' }])
  assert.ok(changes('A0'.repeat(220), 'B0'.repeat(220)).length <= 32)
  assert.ok(changes('a'.repeat(64000), 'b'.repeat(64000)).length <= 1)
})
