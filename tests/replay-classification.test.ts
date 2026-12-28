import assert from 'node:assert/strict'
import { test } from 'node:test'
import { maxBranchHistory, type SandboxEvaluation } from '../sandbox.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'
import { hasUnclearOrderDigits, orderReference } from '../server/orderReference.ts'
import { declinesOrderReply } from '../server/refusal.ts'
import { evaluateSandbox, evaluateSandboxAsync } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { readTurnHistory } from '../server/turnHistory.ts'
import { resolveResume, resumeKind, turnContext } from '../server/turnResume.ts'
import type { Evaluation, State } from '../shared.ts'

function add(state: State, texts: string[], expected = 'unknown') {
  const id = 's-' + state.evaluations.length
  const messages = texts.map((text, i) => ({ id: id + '-' + i, text, role: 'user' as const, createdAt: i }))
  state.sessions.push({
    id,
    agentId: 'mia',
    name: '',
    channel: 'voice',
    status: 'active',
    createdAt: 0,
    updatedAt: 1,
    messages,
    intents: [],
  })
  const sample: Evaluation = {
    id: 'e-' + id,
    agentId: 'mia',
    text: texts.at(-1)!,
    expected,
    origin: { kind: 'turn', sessionId: id, messageId: messages.at(-1)!.id },
  }
  state.evaluations.push(sample)
  return sample
}

test('兼容数字、残缺标签、中文口述及续接词仍先按原规则归一化', () => {
  const omitted = { ids: [], ambiguous: false, slotOnly: false }
  for (const text of ['营业时间', '退款', 'Can I get a refund?', '昨天的订单'])
    assert.deepEqual(orderReference(text), omitted, text)
  for (const text of ['ＳＣ２０２６０５１８', 'Ｓ Ｃ ②⓪②⑥⓪⑤①⑧', 'SC𝟚𝟘𝟚𝟞𝟘𝟝𝟙𝟠'])
    assert.deepEqual(orderReference(text), { ids: ['SC20260518'], ambiguous: false, slotOnly: true }, text)
  for (const text of [
    'S',
    'ＳＣ',
    '订单编号是',
    '订 单 号',
    '退款二零二六',
    'Order number',
    '123。四',
    '取消订单SC20260518、9',
  ])
    assert.equal(orderReference(text).ambiguous, true, text)
  for (const text of [
    '继续',
    '麻烦你接着讲',
    '再说一遍',
    'ＲＥＳＵＭＥ',
    'ⓒｏｎｔｉｎｕｅ',
    '继 续',
    'please resume my order',
  ]) {
    assert.equal(resumeKind(text), text.startsWith('please') ? 'named' : 'repeat', text)
  }
  assert.equal(resumeKind('今天的营业时间'), undefined)
})

test('尾部连续单号与语音分组、单号标签、金额及撤回保持独立', () => {
  for (const text of ['查订单 ＳＣ２０２６０５１８', '查物流 SC20260518', '订单号：SC20260518']) {
    assert.equal(hasUnclearOrderDigits(text), false, text)
    assert.deepEqual(orderReference(text).ids, ['SC20260518'], text)
    assert.equal(resumeKind(text), undefined)
    assert.equal(declinesOrderReply(text), false)
  }
  for (const text of [
    '退款 SC20260518，9',
    '退款 SC20260518  9',
    '单号 1234-5678',
    'SC2026',
    '退款 123元',
    '退款订单号 二 零 二 六',
    '订单号码是',
    '撤销退款，订单号是 S',
  ])
    assert.equal(hasUnclearOrderDigits(text), true, text)
  for (const text of [
    '请 不 要。',
    '刚才的申请作废',
    '撤 回 刚 才',
    '取 消 刚 才 的 申 请',
    '刚才那笔算了',
    '上一笔不用了',
    '不用 SC20260518',
    'No.',
    'Don ’ t.',
    'Never mind.',
    'Please withdraw my request.',
  ])
    assert.equal(declinesOrderReply(text), true, text)
  for (const text of ['C O N T I N U E', 'ｒｅｓｕｍｅ', '请再说一遍', 'ｃｏｎｔｉｎｕⓔ'])
    assert.equal(resumeKind(text), 'repeat', text)
})

test('多单澄清后可找回部分完成或待核实的原请求，不能续接失效或错规则的请求', () => {
  const state = seed(false)
  const number = 'SC20260518'
  const original = '退款 ' + number
  add(state, [original, '退款 SC20260519', '继续退款'])
  const session = state.sessions.at(-1)!
  const prior = planTurn(state, 'mia', original)[0].intent
  const other = planTurn(state, 'mia', session.messages[1].text)[0].intent
  prior.messageId = session.messages[0].id
  other.messageId = session.messages[1].id
  other.status = 'waiting_approval'
  session.intents.push(prior, other)
  const choice = { type: prior.type, ruleId: prior.ruleId }
  session.messages.at(-1)!.caseInfo = { continuationChoice: choice }
  const resolve = () =>
    resolveResume(
      session,
      turnContext(session),
      number,
      planTurn(state, 'mia', number, session, undefined, choice),
      (_, intent) => (intent.status === 'partial' ? 'completed' : intent.status),
    )
  for (const status of ['completed', 'partial', 'uncertain']) {
    prior.status = status
    const result = resolve()
    assert.equal(result.kind, 'reuse', status)
    if (result.kind === 'reuse') assert.deepEqual(result.intents, [prior])
  }
  prior.status = 'cancelled'
  assert.equal(resolve().kind, 'closed')
  prior.status = 'partial'
  prior.ruleId = 'different'
  assert.equal(resolve().kind, 'closed')
})

test('同一句重放必须新建轮次、重新定位已有审批，并限定本次政策和附件状态', () => {
  const state = structuredClone(seed(false))
  const text = '如果未发货才退款 SC20260519'
  const repeat = add(state, [text, text])
  const first = prepareEvaluations(state)(repeat)
  const [resumed] = first.plan()
  assert.equal(resumed.intent.status, 'waiting_approval')
  assert.equal(resumed.intent.entities.shipping_status, 'not_shipped')
  assert.deepEqual(resumed.calls, [])
  assert.notEqual(first.plan()[0].intent.id, resumed.intent.id)
  const question = '营业时间'
  const sample = add(state, [question, question])
  const prepared = prepareEvaluations(state)(sample)
  assert.equal(prepared.plan()[0].intent.type, 'knowledge.query')
  state.interruption.backchannels.push(question)
  assert.equal(prepared.plan()[0].intent.type, 'unknown')
  const anchor = state.sessions.at(-1)!.messages.at(-1)!
  anchor.attachments = [{ name: 'sample.txt', mime: 'text/plain', url: 'data:text/plain,local' }]
  const [attached] = prepareEvaluations(state)(sample).plan()
  assert.equal(attached.intent.type, 'knowledge.query')
  assert.equal(prepared.plan()[0].intent.type, 'unknown')
})

test('相邻同句保留逐次知识查询，读取时修改中断词不沿用旧分类', () => {
  const state = structuredClone(seed(false))
  const text = '会员青栀积分'
  const sample = add(state, [text, text])
  let searches = 0
  const prepared = prepareEvaluations(state, () => {
    searches++
    if (searches === 1) state.interruption.stops.push(text)
    return []
  })(sample)
  assert.match(prepared.plan()[0].intent.reason!, /停止/)
  assert.equal(searches, 1)
  state.interruption.stops.pop()
  prepared.plan()
  assert.equal(searches, 3)
})

test('40 轮同句前文的跨会话批次能及时中止，重跑不复用锚点、条件或任务', async () => {
  const state = structuredClone(seed(false))
  state.sessions = []
  state.evaluations = []
  const prefix = Array<string>(maxBranchHistory - 2).fill('营业时间')
  for (let i = 0; i < 30; i++) {
    const cancel = i % 2 === 0
    add(
      state,
      [...prefix, cancel ? '取消订单' : '如果没发货才退款', '查物流 SC20260519', 'SC20260518'],
      cancel ? 'order.cancel' : 'order.refund',
    )
  }
  const before = structuredClone(state)
  const controller = new AbortController()
  const seen: string[] = []
  const read: typeof readTurnHistory = (session, id) => {
    seen.push(session.id)
    if (seen.length === 1) setImmediate(() => controller.abort())
    return readTurnHistory(session, id)
  }
  const config = { tools: {} }
  await assert.rejects(evaluateSandboxAsync(state, config, undefined, controller.signal, undefined, read), {
    name: 'AbortError',
  })
  assert.ok(seen.length > 0 && seen.length < state.evaluations.length)
  assert.deepEqual(
    seen,
    state.sessions.slice(0, seen.length).map((s) => s.id),
  )
  assert.deepEqual(state, before)
  const expected = evaluateSandbox(state, config)
  const actual = await evaluateSandboxAsync(state, config, undefined, new AbortController().signal)
  const normalize = (rows: SandboxEvaluation[]) => rows.map(({ at: _, ...row }) => row)
  assert.deepEqual(normalize(actual), normalize(expected))
  const prepare = prepareEvaluations(state)
  for (const [i, row] of actual.entries()) {
    const sample = state.evaluations[i]
    assert.equal(row.passed, true)
    assert.equal(row.contextCount, maxBranchHistory)
    assert.deepEqual(row.origin, sample.origin)
    const [plan] = prepare(sample).plan()
    assert.deepEqual(
      plan.calls.map((c) => [c.id, c.approval]),
      [[sample.expected, true]],
    )
    assert.equal(plan.intent.entities.orderId, sample.text)
    assert.equal(plan.intent.entities.shipping_status, i % 2 ? 'not_shipped' : undefined)
  }
  assert.deepEqual(state, before)
})
