import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keywordScore, matchesTerm } from '../intentTerms.ts'
import { planTurn } from '../server/intent.ts'
import { arrange } from '../server/intentOrder.ts'
import { seed } from '../server/seed.ts'

test('词条归一化在同长替换、排序与中英文改口后与逐词扫描一致，不缓存客户输入', () => {
  const terms = ['取消', ' Request ', '退款', 'İ', ' Cancel ', '补开', '  ', '取消订单']
  const check = () => {
    const before = terms.slice()
    for (const source of [
      '取消订单',
      '请不要取消订单，然后退款',
      'please request',
      'Cancel',
      'do not cancel',
      'İ',
      '开票',
      '补开发票',
      '免邮',
      '请勿更改',
      '退款',
      '查单',
      '',
    ]) {
      const text = source.toLowerCase()
      let expected = 0
      for (const term of terms) {
        const word = term.trim()
        if (matchesTerm(text, word.toLowerCase())) expected = Math.max(expected, word.length)
      }
      assert.equal(keywordScore(text, terms), expected, source)
    }
    assert.deepEqual(terms, before)
  }
  check()
  terms[2] = '免邮'
  check()
  terms.reverse()
  check()
  terms.splice(1, 3, '查单')
  check()
  terms.length = 0
  check()
})

test('单意图快速排序保留父级缺席、循环拒绝、优先级、补槽和插问语义', () => {
  const state = seed(false)
  const [open] = planTurn(state, 'mia', '退款')
  const rule = state.rules.find((r) => r.id === open.intent.ruleId)!
  const [query] = planTurn(state, 'mia', '查订单 SC20260518')
  const [complete] = planTurn(state, 'mia', '退款 SC20260519')
  rule.priority = 90
  rule.parentId = query.intent.ruleId
  const [resumed] = arrange(state, [complete], [open.intent], '退款 SC20260519')
  assert.equal(resumed.intent.resumesId, open.intent.id)
  assert.equal(resumed.intent.rank, 1)
  assert.equal(resumed.intent.priority, 90)
  assert.equal(resumed.intent.parentIntentId, undefined)
  assert.equal(
    arrange(state, [query], [open.intent], '查订单 SC20260518')[0].intent.interruptedId,
    open.intent.id,
  )
  rule.parentId = rule.id
  assert.throws(() => arrange(state, [complete], [], '退款 SC20260519'), /不能循环嵌套/)
})
