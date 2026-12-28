import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scoped, translate } from '../web/english.ts'

test('相同的中文词条在访客与评审界面分别使用本地语义', () => {
  assert.equal(scoped.support('已转人工'), 'Transferred to a person')
  assert.equal(scoped.taskReview('已转人工'), 'Handed off')
  assert.equal(scoped.support('转人工'), 'Talk to a person')
  assert.equal(scoped.dashboard('自定义指标'), 'Customize metrics')
  assert.equal(scoped.race('通过'), 'Passed')
  assert.equal(scoped.leaderboard('模型'), 'Model')
})

test('局部词典复用公共词条，保持首尾空白，不处理未知文本或原型属性', () => {
  assert.equal(scoped.support('  已转人工 '), '  Transferred to a person ')
  assert.equal(scoped.taskReview('搜索模型或供应商'), 'Search models or providers')
  for (const tr of [translate, ...Object.values(scoped)]) {
    for (const text of ['', '原始留言 $&  890', 'toString', '__proto__']) assert.equal(tr(text), text)
  }
})
