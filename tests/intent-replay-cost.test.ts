import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../shared.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'
import { replayTextReader } from '../server/replayText.ts'
import { parseSpeech, retractFocused } from '../server/refusal.ts'
import { seed } from '../server/seed.ts'
import { resolveResume, reusePendingWrite, turnContext } from '../server/turnResume.ts'

const a = 'SC20260518'
const b = 'SC20260519'

function history(id: string, lines: string[]): Session {
  return {
    id,
    name: '',
    agentId: 'mia',
    channel: 'voice',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: lines.map((text, n) => ({ id: id + '/' + n, text, role: 'user', createdAt: n })),
  }
}

test('撤回词面预筛覆盖分散汉字、作废、完整英文词，仍拒绝把询问和直接撤单视为撤回申请', () => {
  for (const phrase of [
    '请撤销上一步操作。',
    '撤 回 刚 才 的 申 请',
    '取消上一笔操作',
    '刚 刚 那 一 单 算 了',
    '麻烦将上次的申请作废吧！',
    '这 次 的 请 求 作 废',
    'NEVERMIND',
    'Please cancel my earlier request.',
    'Don’t go through with it, thanks!',
    'forget that one',
  ])
    assert.equal(retractFocused(phrase), true, phrase)
  for (const phrase of [
    '查订单 ＳＣ20260518',
    '查物流 ' + b,
    '取消订单 ' + a,
    '取消上次的申请有费用吗？',
    '撤回刚才的申请？',
    'please cancel order ' + b,
    '营业时间',
  ])
    assert.equal(retractFocused(phrase), false, phrase)
})

test('先查再写和外部别名两条路径复用实际变更，纯查询不访问审批记录', () => {
  const state = seed(false)
  const text = '退款 ' + a
  const session = history('owner', [text])
  const owner = planTurn(state, 'mia', text)[0].intent
  owner.messageId = session.messages[0].id
  owner.status = 'waiting_approval'
  owner.capabilityId = 'order.query'
  session.intents.push(owner)
  const context = turnContext(session)
  const read = planTurn(state, 'mia', '查订单 ' + a)
  const noStatus = () => assert.fail('纯查询不读取变更回执')
  assert.equal(resolveResume(session, context, '查订单 ' + a, read, noStatus).kind, 'plan')
  assert.equal(
    reusePendingWrite(session, read, {}, () => true, noStatus),
    undefined,
  )
  for (const external of [false, true]) {
    const [request] = planTurn(state, 'mia', text)
    if (external) {
      request.externalOrder = { id: 'warehouse.refund', operation: 'order.refund' }
      request.calls[0].id = request.externalOrder.id
    }
    request.calls.unshift({ id: 'order.query', approval: false, waitMs: 0 })
    request.intent.capabilityId = 'order.query'
    const lookups: string[] = []
    const status = (_: Session, intent: typeof owner, operation: string) => {
      assert.equal(intent, owner)
      lookups.push(operation)
      return 'waiting_approval'
    }
    const resume = resolveResume(session, context, text, [request], status)
    assert.equal(resume.kind, 'reuse')
    assert.equal(resume.intents[0], owner)
    const reused = reusePendingWrite(session, [request], {}, () => true, status)
    assert.equal(reused?.intent, owner)
    assert.deepEqual(reused?.calls, [])
    assert.deepEqual(lookups, ['order.refund', 'order.refund'])
  }
})

test('密集插问后同批复述只引用本会话审批，其他订单仍独立规划', () => {
  const state = seed(false)
  const lines = Array.from({ length: 38 }, (_, i) =>
    i % 2 ? '营业时间' : '查物流 SC' + String(20261000 + i),
  )
  state.sessions = [a, b].map((target) =>
    history(target, [...lines, '取消订单 ' + target, '查物流 ' + b, '取消订单 ' + a]),
  )
  const before = structuredClone(state.sessions)
  const prepare = prepareEvaluations(state)
  for (const session of [...state.sessions, state.sessions[0]]) {
    const input = session.messages.at(-1)!
    const sample = prepare({
      id: session.id,
      text: input.text,
      expected: 'order.cancel',
      agentId: 'mia',
      origin: { kind: 'turn', sessionId: session.id, messageId: input.id },
    })
    assert.equal(sample.contextCount, 40)
    const [plan] = sample.plan()
    assert.equal(plan.intent.type, 'order.cancel')
    assert.equal(plan.intent.entities.orderId, a)
    assert.deepEqual(
      plan.calls.map((step) => [step.id, step.approval]),
      session.id === a ? [] : [['order.cancel', true]],
    )
  }
  assert.deepEqual(state.sessions, before)
})

test('同一查单前缀只复用普通话语，规范化后含数字的停词、附和与纠正仍按本轮号码识别', () => {
  const { rules, interruption } = structuredClone(seed(false))
  const reader = replayTextReader(true)
  const lookup = '查物流 ＳＣ'
  function classify(text: string) {
    const facts = reader(text)
    const result = reader.parseFor(interruption)(text, interruption, rules)
    assert.deepEqual(result, parseSpeech(text, interruption, rules), text)
    return { facts, act: result.act }
  }
  // Force transient siblings of a retained prefix and probe both sides
  // of the admission boundary without pinning any of the later IDs.
  for (let n = 0; n < 135; n++) {
    const digits = String(20263000 + n)
    const { facts, act } = classify(lookup + digits)
    assert.equal(act, 'normal')
    assert.deepEqual(facts?.reference.ids, ['SC' + digits])
  }
  for (const [field, word, expected, neighbor] of [
    ['stops', '查物流 SC２０２６０５１８', 'stop', 'normal'],
    ['corrections', '查物流 SC2026051⑧', 'correct', 'normal'],
    ['backchannels', '查物流 SC20260518', 'backchannel', 'normal'],
    ['corrections', '查物流 SC', 'correct', 'correct'],
  ] as const) {
    const words = interruption[field]
    const original = words[0]
    words[0] = word
    assert.equal(classify(lookup + '20260519').act, neighbor)
    assert.equal(classify(lookup + '20260518').act, expected)
    words[0] = original
    assert.equal(classify(lookup + '20260518').act, 'normal')
  }
})

test('同批直查后的数字关键词改写、非直查拒绝和知识回调不可沿用普通分类', () => {
  const state = structuredClone(seed(false))
  const reader = replayTextReader(true)
  const { interruption, rules } = state
  const parse = reader.parseFor(interruption)
  const key = ['sc20260519']
  for (const [i, id] of [a, b, a].entries()) {
    const text = '查订单 ' + id
    const facts = reader(text)!
    assert.equal(parse(text, interruption, rules).act, 'normal')
    if (i === 2) key[0] = 'sc20260518'
    assert.equal(facts.score(0, key) > 0, i !== 0)
    assert.equal(facts.score(0, ['查订单']) > 0, true)
    for (const prefix of ['不要退款 ', '撤回退款申请 ', '取消订单 ', '只问费用 ']) {
      const changed = prefix + id
      reader(changed)
      assert.deepEqual(parse(changed, interruption, rules), parseSpeech(changed, interruption, rules))
    }
  }
  const stop = '查订单 ' + b
  const session = history('edit', ['查订单 ' + a, '青栀的说明', stop])
  state.sessions = [session]
  let searches = 0
  const plan = prepareEvaluations(state, () => {
    searches++
    interruption.stops[0] = stop
    return []
  })({
    id: 'i',
    text: stop,
    expected: 'unknown',
    agentId: 'mia',
    origin: { kind: 'turn', sessionId: session.id, messageId: session.messages.at(-1)!.id },
  }).plan()
  assert.equal(searches, 1)
  assert.match(plan[0].intent.reason!, /停止/)
  assert.deepEqual(plan[0].calls, [])
})
