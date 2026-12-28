import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keywordScore } from '../intentTerms.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { feeSignals, feeDecisions } from '../server/feeDecision.ts'
import { feeCriteria, feeEvidence } from '../server/feeEvidence.ts'
import { feeChange, feeClarification, feeClarificationCue } from '../server/feeFollowUp.ts'
import { planTurn } from '../server/intent.ts'
import { arrange, openRequests } from '../server/intentOrder.ts'
import { isPolicyQuestion, knowledgeTopic } from '../server/knowledgeQuery.ts'
import { orderCondition } from '../server/orderCondition.ts'
import { consultationKind } from '../server/orderConsultation.ts'
import { orderReference, unboundOtherOrder } from '../server/orderReference.ts'
import { ordinalWithdrawal } from '../server/ordinalWithdrawal.ts'
import { declinesOrderReply, parseSpeech } from '../server/refusal.ts'
import { replayTextReader, type ReplayText } from '../server/replayText.ts'
import { seed } from '../server/seed.ts'
import { classifyInput } from '../server/turnPlanning.ts'
import { resumeKind } from '../server/turnResume.ts'

// Derive the oracle directly, without either replay reader or shared slots.
function verify({ score, ...actual }: ReplayText, text: string) {
  const reference = orderReference(text)
  const topic = knowledgeTopic(text)
  assert.deepEqual(
    actual,
    {
      text,
      reference,
      topic,
      another: unboundOtherOrder(text, reference.ids),
      condition: orderCondition(text),
      withdrawal: ordinalWithdrawal(text),
      declining: declinesOrderReply(text),
      resume: resumeKind(text),
      consultation: consultationKind(text),
      feeCue: feeClarificationCue(text),
      feeSignals: feeSignals(text),
      informational: isPolicyQuestion(text, topic),
    },
    text,
  )
  for (const terms of [
    ['查订单'],
    ['退款'],
    ['20260518'],
    ['sc20260519'],
    ['sc'],
    ['查', 'Ｃ'],
    ['99999999'],
  ])
    assert.equal(score(0, terms), keywordScore(text.toLowerCase(), terms), text)
}

test('标准单号仅共享不随尾号变化的文本事实，与逐句解析逐字段一致', () => {
  const labels = ['', '订单', '订单号', '单号']
  for (const intro of ['', '请', '帮我', '请帮我'])
    for (const verb of ['查', '查询', '查看', '查一下'])
      for (const subject of ['订单', '物流', '快递']) labels.push(intro + verb + subject)
  for (const [i, prefix] of [
    ...labels,
    '查物流  ',
    ' 查物流',
    '查订单\t',
    '查订单　',
    '查上一个订单',
    '退款',
    '不要取消订单',
    '第二笔退款',
    '查订单，如果没发货才退款',
    '查订单，取消另一笔',
    '门店手续费',
    '我指的是会员',
    'SC20260518，查订单',
    'this is order ',
    '请撤回第一笔退款',
    '查订单 10元',
    '查订单，订单号是',
  ].entries()) {
    const read = replayTextReader(true)
    for (const marker of ['SC', 'sc', 'ＳＣ', 'Ｓc', 'sＣ', 'ｓｃ', 'S C', 'SC ', 'SＣ-']) {
      const stem = prefix + (i % 2 ? ' ' : '') + marker
      for (const suffix of [
        '00000001',
        '20260518',
        '99999999',
        '20260519',
        '２０２６０５１８',
        '20260518。',
        '20260518.9',
        '20260518、9',
        '20260518\n',
        '2026051',
        '202605180',
      ]) {
        const text = stem + suffix
        verify(read(text)!, text)
      }
    }
  }
})

test('单号和引用独立，超过批次上限仍提取当前编号，不复用上一个会话的引用', () => {
  const read = replayTextReader(true)
  const first = read('查物流 ＳＣ20260518')!
  first.reference.ids[0] = 'OTHER'
  for (let i = 0; i < 155; i++) {
    const digits = String(20261000 + i)
    const text = '查物流 ＳＣ' + digits
    const next = read(text)!
    assert.deepEqual(next.reference.ids, ['SC' + digits])
    assert.equal(next.topic, '查物流 SC' + digits)
    assert.notEqual(next.reference, first.reference)
    if (i >= 128) assert.notEqual(next, read(text))
  }
  assert.equal(read('查订单 SC20260518'), undefined)
})

const question = '办理返款 SC20260518，需要手续费吗？'
const gap = '青栀积分的说明'
function history(words: string[]) {
  const state = structuredClone(seed(false))
  const alias = {
    ...state.rules.find((r) => r.type === 'order.refund')!,
    id: 'f-alt',
    type: 'credit.back',
    keywords: ['办理返款'],
  }
  state.rules.push(alias)
  const messages = words.map((text, i) => ({ role: 'user' as const, id: 'u' + i, text, createdAt: i }))
  state.sessions.push({
    id: 'f',
    agentId: 'mia',
    name: '',
    channel: 'chat',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    messages,
    intents: [],
  })
  const anchor = messages.at(-1)!
  const sample = {
    id: 'sample',
    agentId: 'mia',
    text: anchor.text,
    expected: 'knowledge.query',
    origin: { kind: 'turn' as const, sessionId: 'f', messageId: anchor.id },
  }
  return { state, alias, sample }
}

test('非相邻询价重复时，知识回调原地切换语音停止词或别名绑定后立即失效', () => {
  const spoken = history([question, gap, question])
  const [stopped] = prepareEvaluations(spoken.state, (text) => {
    assert.equal(text, gap)
    spoken.state.interruption.stops.push(question)
    return []
  })(spoken.sample).plan()
  assert.match(stopped.intent.reason!, /停止/)
  assert.deepEqual(stopped.calls, [])
  const { state, alias, sample } = history([question, gap, question, '北京门店的'])
  const prepared = prepareEvaluations(state, (text) => {
    assert.equal(text, gap)
    alias.capabilityId = 'order.cancel'
    return []
  })(sample)
  const [after] = prepared.plan()
  assert.equal(after.inputText, '北京门店取消订单手续费')
  assert.deepEqual(after.intent.feeContext, { service: '取消订单', place: '北京门店' })
  assert.deepEqual(after.intent.entities, {})
})

test('同一来源反复比较按当次规则重新识别，返回的费用上下文不能污染下一次计划', () => {
  const { state, alias, sample } = history([question, '上海门店的', question, '北京门店的'])
  const context = prepareEvaluations(state)(sample)
  const [a] = context.plan()
  assert.equal(a.inputText, '北京门店退款手续费')
  a.intent.feeContext!.place = '错误门店'
  const [b] = context.plan()
  assert.notEqual(b.intent.id, a.intent.id)
  assert.equal(b.intent.feeContext!.place, '北京门店')
  const alt = structuredClone(state)
  alt.rules.find((r) => r.id === alias.id)!.capabilityId = 'order.cancel'
  assert.equal(context.plan(alt)[0].inputText, '北京门店取消订单手续费')
  alias.keywords.splice(0, 1, '另一服务')
  assert.equal(context.plan()[0].intent.feeFollowUp, undefined)
  alias.keywords[0] = '办理返款'
  assert.equal(context.plan()[0].inputText, '北京门店退款手续费')
})

test('费用咨询遇到自定义人工关键词仍按当时的接待规则转接，移除关键词再恢复知识查询', () => {
  const { state, sample } = history(['营业时间', question])
  const transfer = state.rules.find((r) => r.type === 'human.transfer')!
  const context = prepareEvaluations(state)(sample)
  const current = () => context.plan().flatMap((p) => p.calls.map((c) => c.id))
  assert.deepEqual(current(), ['knowledge.query'])
  transfer.keywords.push('办理返款')
  assert.deepEqual(current(), ['human.transfer'])
  transfer.keywords.pop()
  assert.deepEqual(current(), ['knowledge.query'])
})

test('同批切换停止词、纠正前缀和简短回应，等长原地替换也必须重新解析', () => {
  const { state } = history(['营业时间'])
  const speech = state.interruption
  const text = '营业时间'
  const reader = replayTextReader()
  reader(text)
  function check() {
    const result = reader.parseFor(speech)(text, speech, state.rules)
    assert.deepEqual(result, parseSpeech(text, speech, state.rules))
    return result.act
  }
  for (const [field, word, expected] of [
    ['stops', text, 'stop'],
    ['corrections', '营业', 'correct'],
    ['backchannels', text, 'backchannel'],
  ] as const) {
    const words = speech[field]
    const prior = words[0]
    assert.equal(check(), 'normal')
    assert.equal(check(), 'normal')
    words[0] = word
    assert.equal(check(), expected)
    words[0] = prior
    assert.equal(check(), 'normal')
  }
})

test('复用普通语句时逐次计算询价限制，否定条款始终跟随当前别名', () => {
  const { state, alias } = history(['我只想问青栀'])
  const speech = state.interruption
  const reader = replayTextReader(true)
  const classify = (text: string) => {
    const facts = reader(text)
    const args = [state.agents[0], text, speech, false, state.rules, facts] as const
    const result = classifyInput(...args, undefined, reader.parseFor(speech))
    assert.deepEqual(result, classifyInput(...args))
    return result
  }
  for (const keyword of ['办理返款', '青栀', '办理返款', '青栀']) {
    alias.keywords[0] = keyword
    const known = keyword === '青栀'
    const question = classify('我只想问青栀')
    assert.equal(question.act, 'normal')
    assert.equal(question.cue, true)
    assert.equal(!!question.limit, known)
    const refusal = classify('不要青栀 SC20260518')
    assert.equal(refusal.act, known ? 'correct' : 'normal')
    assert.equal(refusal.aliases?.size ?? 0, known ? 1 : 0)
  }
})

test('同批在网页和电话之间切换，重放使用当前通道词典并保留原样本方向', () => {
  const text = '营业时间'
  const { state, sample } = history([text])
  const speech = state.interruption
  speech.phone = { inbound: { ...speech, stops: [...speech.stops, text] } }
  const prepare = prepareEvaluations(state)
  const chat = prepare(sample)
  const session = state.sessions.at(-1)!
  session.channel = 'voice'
  session.phone = { direction: 'inbound', phase: 'connected' }
  const phone = prepare(sample)
  for (let i = 0; i < 3; i++) {
    assert.equal(chat.plan()[0].intent.type, 'knowledge.query')
    const [stopped] = phone.plan()
    assert.match(stopped.intent.reason!, /停止/)
    assert.deepEqual(stopped.calls, [])
  }
  speech.phone.inbound!.stops.pop()
  assert.equal(phone.plan()[0].intent.type, 'knowledge.query')
})

test('普通句复用与原文共用 128 条上限，临时的同前缀编号不延长留存', () => {
  const { state } = history(['营业时间'])
  const reader = replayTextReader(true)
  const profile = state.interruption
  let hits = 0
  const speech = {
    ...profile,
    get stops() {
      hits++
      return profile.stops
    },
  }
  const parse = reader.parseFor(speech)
  const known = '查订单 SC20260518'
  reader(known)
  parse(known, speech, state.rules)
  const parsed = hits
  parse(known, speech, state.rules)
  assert.equal(hits, parsed)
  for (let i = 1; i < 128; i++) reader('编号' + i)
  for (const value of ['查订单 SC20260519', '营业时间', '长'.repeat(513)]) {
    reader(value)
    for (let n = 0; n < 3; n++) {
      const previous = hits
      assert.equal(parse(value, speech, state.rules).act, 'normal')
      assert.ok(hits > previous)
    }
  }
})

test('费用限定与实际查价采用同一业务及人群边界，别名改绑后重新识别', () => {
  const { state, alias } = history([question])
  for (const [text, expected] of [
    ['北京门店会员办理返款 手续费多少？', { service: '退款', requested: '北京门店', audience: 'member' }],
    ['上海门店非会员退款手续费', { service: '退款', requested: '上海门店', audience: 'non-member' }],
    ['耳机退货手续费', { service: '退货', requested: '耳机', audience: undefined }],
    ['取消订单和退款手续费', undefined],
    ['会员和非会员退款手续费', undefined],
    ['营业时间', undefined],
  ] as const) {
    assert.deepEqual(feeCriteria(text, state.rules), expected, text)
    assert.deepEqual(feeEvidence(text, state.rules)?.criteria, expected, text)
  }
  const evidence = feeEvidence(question, state.rules)!
  evidence.record('cny100')
  evidence.record('cny300')
  assert.equal(evidence.conflict, true)
  assert.equal(feeEvidence(question, state.rules)?.conflict, false)
  alias.capabilityId = 'order.cancel'
  assert.equal(feeCriteria(question, state.rules)?.service, '取消订单')
  assert.equal(feeEvidence(question, state.rules)?.criteria?.service, '取消订单')
})

test('同一修正用语须逐次匹配旧门店，跨会话不能带入上一次承接结果', () => {
  const key = '不是北京门店，是上海门店'
  const build = (location: string) => history([question, location + '门店的', '那会员呢？', key])
  const { state, sample } = build('北京')
  const alternate = build('广州').state.sessions.at(-1)!
  alternate.id = 'other'
  state.sessions.push(alternate)
  const other = { ...sample, id: 'other-case', origin: { ...sample.origin, sessionId: alternate.id } }
  const prepare = prepareEvaluations(state)
  for (const current of [sample, other, other, sample]) {
    const [result] = prepare(current).plan()
    if (current === sample) {
      assert.equal(result.inputText, '上海门店会员退款手续费')
      assert.deepEqual(
        result.calls.map((c) => c.id),
        ['knowledge.query'],
      )
      assert.deepEqual(result.intent.entities, {})
    } else {
      assert.equal(result.intent.feeFollowUp, undefined)
      assert.deepEqual(result.calls, [])
    }
  }
})

test('只保留本批已接纳的追问用词，商品与门店的纠正均核对上一项', () => {
  const read = replayTextReader()
  const words = '是耳机，不是手机'
  read(words)
  const parsed = read.feeChange(words)!
  assert.equal(parsed, read.feeChange(words))
  assert.ok(Object.isFrozen(parsed))
  assert.ok('old' in parsed && Object.isFrozen(parsed.replacement))
  for (const product of ['手机', '电脑', undefined, '手机']) {
    const last = { service: '退款' as const, product }
    const value = feeChange(words, last, read.feeChange)
    assert.deepEqual(value, feeChange(words, last))
    assert.deepEqual(value, product === '手机' ? { product: '耳机' } : undefined)
  }
  for (let i = 1; i < 128; i++) read('第' + i + '条')
  const extra = '那上海门店呢？'
  assert.equal(read(extra), undefined)
  assert.notEqual(read.feeChange(extra), read.feeChange(extra))
})

test('同一重放保留原有业务实例的续办和撤回，不以同一文本替代审批或知识引用', () => {
  const write = '退款 SC20260518'
  for (const ending of ['继续退款', write]) {
    const { state, sample } = history([write, '营业时间', ending])
    const prepare = prepareEvaluations(state)
    const [prior] = prepare(sample).plan()
    assert.equal(prior.intent.status, 'waiting_approval')
    assert.equal(prior.intent.entities.orderId, 'SC20260518')
    assert.deepEqual(prior.calls, [])
    assert.notEqual(prepare(sample).plan()[0].intent.id, prior.intent.id)
  }
  const { state, sample } = history([write, '撤回退款 SC20260518', '继续退款'])
  const [cancelled] = prepareEvaluations(state)(sample).plan()
  assert.notEqual(cancelled.intent.status, 'waiting_approval')
  assert.deepEqual(cancelled.calls, [])
  const read = history([question, '北京门店的', '再说一遍'])
  const [repeat] = prepareEvaluations(read.state)(read.sample).plan()
  assert.equal(repeat.intent.feeFollowUp?.query, '北京门店退款手续费')
  assert.equal(repeat.intent.status, 'completed')
  assert.deepEqual(repeat.calls, [])
})

test('询价后的澄清保留咨询、进度、带条件操作与独立别名申请各自的规划', () => {
  for (const text of ['我指的是办理返款', '不是退货，是退款', '北京门店的退款', 'I mean refunds']) {
    assert.equal(feeClarification(text, false), undefined)
    assert.match(feeClarification(text, true)!, /请说明要咨询的收费项目/, text)
    const { state, sample } = history([question, text])
    const [plan] = prepareEvaluations(state)(sample).plan()
    assert.deepEqual(plan.calls, [], text)
    assert.deepEqual(plan.intent.entities, {}, text)
  }
  for (const [text, type, calls, entities] of [
    ['我指的是退款的进度', 'order.query', [], {}],
    ['我指的是办理返款要手续费吗', 'knowledge.query', ['knowledge.query'], {}],
    ['I mean refund policy', 'knowledge.query', ['knowledge.query'], {}],
    ['办理返款 SC20260519', 'credit.back', ['order.refund'], { orderId: 'SC20260519' }],
    [
      '如果未发货才退款 SC20260518',
      'order.refund',
      ['order.refund'],
      { orderId: 'SC20260518', shipping_status: 'not_shipped' },
    ],
  ] as const) {
    assert.equal(feeClarification(text, true), undefined, text)
    const { state, sample } = history([question, text])
    const [plan] = prepareEvaluations(state)(sample).plan()
    assert.equal(plan.intent.type, type, text)
    assert.deepEqual(
      plan.calls.map((c) => c.id),
      calls,
      text,
    )
    assert.deepEqual(plan.intent.entities, entities, text)
    if (type === 'credit.back' || type === 'order.refund') assert.ok(plan.calls[0].approval, text)
  }
})

test('收费条件按最长可用别名还原，同类词可重复，冲突的会员与业务不能给出单一口径', () => {
  const { state, alias } = history([question])
  alias.keywords.push('返款', ' 原路返款 ', '返款3', '会员返款')
  for (const [text, expected] of [
    ['原路返款手续费', { service: '退款', requested: '', audience: undefined }],
    ['会员会员退款退款手续费', { service: '退款', requested: '', audience: 'member' }],
    ['退款和退货手续费', undefined],
    ['会员和黄金会员退款手续费', undefined],
    ['退货退款手续费', { service: '退货退款', requested: '', audience: undefined }],
  ] as const) {
    assert.deepEqual(feeCriteria(text, state.rules), expected, text)
    assert.deepEqual(feeEvidence(text, state.rules)?.criteria, expected, text)
  }
  alias.enabled = false
  assert.equal(feeCriteria('原路返款手续费', state.rules), undefined)
})

test('门店和会员短答仍区分纠正、否定及收费项目，空格、兼容字和全角输入走完整匹配', () => {
  for (const text of ['北京门店的', '那上海门店呢？', '那会员呢！', '我指的是退款政策', '退款手续费多少？'])
    assert.equal(feeClarification(text, true), undefined, text)
  for (const [text, expected] of [
    ['我不属于普通会员', /会员类别/],
    ['没开通会员', /会员类别/],
    ['\uF967是会员', /会员类别/],
    ['非北京门店', /门店或商品/],
    ['说的是另外那家', /具体门店/],
    ['是北京门店，不是上海门店', /具体门店/],
    ['换成其它地区', /具体门店/],
    ['指的是那家', /具体门店/],
    ['那上海门店的退款呢？', /收费项目/],
    ['高级会员的改址', /收费项目/],
    ['我 指 的 是 返 款', /收费项目/],
    ['Ｉ　ｍｅａｎ　ｒｅｆｕｎｄ', /收费项目/],
    ['上海门店的 退 款', /收费项目/],
  ] as const) {
    assert.match(feeClarification(text, true)!, expected, text)
    assert.equal(feeClarification(text, false), undefined, text)
  }
  // Leading space exercises the ordinary normalization path. The short
  // form must agree, including when a service name follows 的.
  for (const place of ['上海门店', '高级会员', '南方地区'])
    for (const tail of ['', '的', '呢', '的退款', '的取消订单', '的退货', '的改址'])
      for (const end of ['', '？', '！', '。', '?!']) {
        const text = place + tail + end
        assert.equal(feeClarification(text, true), feeClarification(' ' + text, true), text)
      }
})

test('单业务报价必须在问题和材料中一致，复用同一材料时别名重新绑定不能借用旧收费依据', () => {
  const { state, alias } = history([question])
  const aliasOnly = { title: '办理返款', passage: '手续费2元。' }
  const shared = { title: '取消订单办理返款', passage: '手续费2元。' }
  const empty = { title: '', passage: '手续费2元。' }
  const match = (text: string) => feeEvidence(text, state.rules)!
  const original = match('退款手续费')
  assert.equal(original.assess(aliasOnly), 'cny200')
  assert.equal(original.assess(shared), undefined)
  assert.equal(original.assess(empty), undefined)
  assert.equal(match('手续费多少').assess(empty), 'cny200')
  assert.equal(match('手续费多少').assess(aliasOnly), undefined)
  assert.equal(match('取消订单办理返款手续费').criteria, undefined)
  assert.equal(match('取消订单办理返款手续费').assess(aliasOnly), undefined)
  alias.capabilityId = 'order.cancel'
  assert.equal(original.assess(aliasOnly), undefined)
  assert.equal(match('退款手续费').assess(aliasOnly), undefined)
  assert.equal(match('取消订单办理返款手续费').assess(shared), 'cny200')
  assert.equal(match('取消订单和退款手续费').assess(shared), undefined)
  alias.capabilityId = 'order.address'
  assert.equal(match('取消订单手续费').assess(shared), undefined)
  assert.equal(match('修改收货地址手续费').assess(aliasOnly), 'cny200')
})

test('收费咨询保留原文，中文连接词或标点两侧的独立查询只使用各自的订单号', () => {
  const state = seed(false)
  const fee = '退款 SC20260518，需要手续费吗'
  for (const text of [fee + '？另外 请说明', fee + '？xcheck_ SC20260519']) {
    const plans = planTurn(state, 'mia', text)
    assert.deepEqual(
      plans.flatMap((p) => p.calls.map((c) => c.id)),
      ['knowledge.query'],
      text,
    )
    assert.equal(plans[0].inputText ?? text, text)
  }
  for (const [part, type] of [
    ['Check order SC20260519', 'order.query'],
    ['查物流 SC20260519', 'logistics.query'],
  ]) {
    for (const sep of [
      '，',
      '。',
      '；',
      '？',
      '！',
      '、',
      ',',
      ';',
      '?',
      '!',
      '另外',
      '同时',
      '顺便',
      '以及',
      '还有',
      ' ，\t',
    ]) {
      for (const text of [fee + sep + part, part + sep + fee]) {
        const plans = planTurn(state, 'mia', text)
        assert.equal(plans.length, 2, text)
        const read = plans.find((p) => p.intent.type === type)!
        const quote = plans.find((p) => p.intent.type === 'knowledge.query')!
        assert.equal(read.inputText, part, text)
        assert.deepEqual(read.intent.entities, { orderId: 'SC20260519' }, text)
        assert.deepEqual(
          read.calls.map((c) => c.id),
          [type],
          text,
        )
        assert.equal(quote.inputText, fee, text)
        assert.deepEqual(quote.intent.entities, {}, text)
        assert.deepEqual(
          quote.calls.map((c) => c.id),
          ['knowledge.query'],
          text,
        )
      }
    }
    const denied = planTurn(state, 'mia', '手续费有争议，拒绝退款 SC20260518另外' + part)
    assert.deepEqual(
      denied.flatMap((p) => p.calls.map((c) => c.id)),
      [type],
    )
    assert.equal(denied[0].inputText, part)
  }
})

test('待补为空、单项和同轮多项时，续办只关联未关闭的最高优先级匹配', () => {
  const { state } = history(['申请退款'])
  const session = state.sessions.at(-1)!
  const missing = planTurn(state, 'mia', '申请退款')[0].intent
  assert.equal(missing.status, 'missing')
  const text = '退款 SC20260518'
  function resume() {
    const plans = planTurn(state, 'mia', text)
    return arrange(state, plans, openRequests(session), text)[0].intent.resumesId
  }
  session.intents.push({ ...missing, id: 'closed', contextClosed: true })
  assert.equal(resume(), undefined)
  session.intents.push({ ...missing, id: 'older', messageId: 'm1', rank: 1 })
  assert.equal(resume(), 'older')
  session.intents.push(
    { ...missing, id: 'first', messageId: 'm2', rank: 1 },
    { ...missing, id: 'second', messageId: 'm2', rank: 2 },
  )
  assert.deepEqual(
    openRequests(session).map((i) => i.id),
    ['first', 'second', 'older'],
  )
  assert.equal(resume(), 'first')
})

test('同一批只共享费用原文的分句，租户别名原位更改后沿用原分句重新校验', () => {
  const state = seed(false)
  const read = replayTextReader(true)
  const a = 'SC20260518',
    b = 'SC20260519'
  const first = '撤回订单 ' + a + ' 的扣费授权'
  const second = '我同意手续费，申请返款 ' + b
  const text = first + '；' + second
  const signals = read(text)!.feeSignals!
  assert.ok(signals.withdrawal)
  assert.deepEqual(signals.parts, [
    { input: first, orderId: a },
    { input: second, orderId: b },
  ])
  const rule = state.rules.find((r) => r.type === 'order.refund')!
  const decide = () => feeDecisions(text, state.rules, read(text)!.feeSignals!.parts)
  const n = rule.keywords.length
  rule.keywords.push('申请返款')
  assert.deepEqual(decide()?.requests, [{ input: second, orderId: b }])
  assert.equal(decide()?.revoke?.orderId, a)
  rule.keywords[n] = '仅查进度'
  assert.equal(decide(), undefined)
  rule.keywords[n] = '申请返款'
  assert.equal(decide()?.requests.length, 1)
  for (const input of [
    '取消订单 ' + a + ' 的自动 支付',
    '撤回扣款授权',
    '不再授权扣 ' + a + ' 的手续费',
    '撤回订单 ' + a + ' 的手续费授权，退款 ' + b + ' 继续办',
    'Cancel order ' + a + ' auto-renewal',
  ]) {
    const facts = read(input)!
    verify(facts, input)
    assert.equal(facts.feeSignals?.withdrawal, true, input)
  }
  assert.equal(read('收1元就行，请退款 ' + a)!.feeSignals?.acceptance, true)
  assert.equal(read('我接受刚才的报价，取消订单 ' + a)!.feeSignals?.prior, true)
  assert.equal(read('上海门店退款 ' + a + ' 手续费多少？')!.feeSignals, undefined)
})
