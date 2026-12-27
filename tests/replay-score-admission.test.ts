import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keywordScore } from '../intentTerms.ts'
import { replayTextReader } from '../server/replayText.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { seed } from '../server/seed.ts'
import { orderReference } from '../server/orderReference.ts'

test('同前缀不同八位数字只复用不含数字的得分，逐次对照原算法并独立提取订单号', () => {
  const read = replayTextReader(true)
  const prefixes = [
    '查订单 SC',
    '查物流 ＳＣ',
    '不要退款 SC',
    '不要取消订单，希望退款SC',
    'check',
    'please CHECK',
    'do not check',
    'check SC',
    'İΣ',
    'Σ',
    'ＡＢ',
    'X1',
  ]
  const terms = [
    ['查订单', '查物流'],
    ['退款', '取消订单'],
    ['check'],
    ['  CHECK ', 'issue'],
    ['İ', 'Σ'],
    ['ＡＢ', 'ＳＣ'],
    ['SC00000001'],
    ['订单', '2'],
    ['00000001', '99'],
    ['x1'],
  ]
  for (const prefix of prefixes) {
    for (const suffix of [
      '00000001',
      '99999999',
      '20260518',
      '00000002',
      '00000001',
      '２００００００１',
      '12345678x',
    ]) {
      const text = prefix + suffix
      const facts = read(text)!
      assert.equal(facts.text, text)
      assert.deepEqual(facts.reference, orderReference(text))
      const detached = facts.score
      for (const [n, words] of terms.entries()) {
        assert.equal(detached(n, words), keywordScore(text.toLowerCase(), words), text)
      }
    }
  }
})

test('同一得分位置原地替换、增删与排序仍依据完整词表，含数字的词不能污染既有值', () => {
  const read = replayTextReader(true)
  const inputs = ['请帮忙 Check SC20260518', '请帮忙 Check SC20260519'].map((text) => read(text)!)
  const words = ['check', 'help']
  for (const change of [
    ['check'],
    ['20260518'],
    ['20260519'],
    ['CHECK SC'],
    ['check', 'SC2'],
    ['SC2', 'check'],
    ['İ', 'check'],
    [' check  '],
    [],
    ['Check', 'check'],
  ]) {
    words.splice(0, words.length, ...change)
    for (const item of inputs)
      assert.equal(item.score(0, words), keywordScore(item.text.toLowerCase(), words))
  }
})

test('128 条原文、每条长度、词表与位置均受限；满额后同前缀仅计算临时事实', () => {
  const read = replayTextReader(true)
  const first = read('查物流 SC20260518')!
  const words = ['查物流']
  let copies = 0
  words.slice = () => {
    copies++
    return [...words]
  }
  for (const n of [64, -1, 0.5, 1000]) assert.equal(first.score(n, words), 3)
  assert.equal(copies, 0)
  assert.equal(first.score(63, words), 3)
  assert.equal(copies, 1)
  const second = read('查物流 SC20260519')!
  assert.equal(second.score(63, words), 3)
  assert.equal(copies, 1)
  words.push(...Array<string>(32).fill('其他'))
  assert.equal(second.score(63, words), 3)
  assert.equal(copies, 1)
  assert.ok(read('文'.repeat(512)))
  assert.equal(read('文'.repeat(513)), undefined)
  for (let i = 3; i < 128; i++) assert.ok(read('用户消息' + i))
  assert.equal(read('未见过的输入'), undefined)
  assert.equal(read('查物流 SC20260518'), first)
  const overflow = read('查物流 SC20260520')!
  assert.deepEqual(overflow.reference.ids, ['SC20260520'])
  assert.notEqual(overflow, read(overflow.text))
  assert.equal(read('查物流 SC２０２６０５２０'), undefined)
  assert.equal(read('查订单 SC20260520'), undefined)
  assert.notEqual(replayTextReader(true)(first.text), first)
})

test('不同会话共享词项得分不共享原始单号或流程，修改规则后与每例新建的规划器一致', () => {
  const state = seed(false)
  state.sessions = []
  state.evaluations = []
  state.agents[0].flowId = state.flows[0].id
  for (let i = 0; i < 152; i++) {
    const id = 'session-' + i
    const text = '查订单 SC' + (20260200 + i)
    const messageId = 'input-' + i
    state.sessions.push({
      id,
      name: '',
      status: 'active',
      agentId: 'mia',
      channel: 'chat',
      createdAt: 0,
      updatedAt: 0,
      intents: [],
      messages: [{ id: messageId, role: 'user', text, createdAt: 0 }],
    })
    state.evaluations.push({
      id,
      agentId: 'mia',
      text,
      expected: 'order.query',
      origin: { kind: 'turn', sessionId: id, messageId },
    })
  }
  const prepare = prepareEvaluations(state)
  const rule = state.rules.find((r) => r.type === 'order.query')!
  function known(plan: ReturnType<ReturnType<ReturnType<typeof prepareEvaluations>>['plan']>) {
    return plan.map(({ intent, calls, nodeIds, edgeIds, conditions }) => ({
      type: intent.type,
      rule: intent.ruleId,
      status: intent.status,
      entities: intent.entities,
      confidence: intent.confidence,
      calls,
      nodeIds,
      edgeIds,
      conditions,
    }))
  }
  for (const [n, row] of state.evaluations.entries()) {
    if (n === 44) rule.keywords.splice(0, rule.keywords.length, 'SC20260244')
    if (n === 60) rule.keywords[0] = '查订单'
    if (n === 70) state.rules.reverse()
    if (n >= 130) rule.enabled = n % 2 === 0
    assert.deepEqual(known(prepare(row).plan()), known(prepareEvaluations(state)(row).plan()), row.text)
  }
})
