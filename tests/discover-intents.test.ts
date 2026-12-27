import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultDiscovery, type DiscoveryReview } from '../intentDiscovery.ts'
import { discoverIntents } from '../server/discoverIntents.ts'
import { planPreview, planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import type { Intent, Session, State } from '../shared.ts'

const now = Date.UTC(2026, 1, 1)
const scan = (state: State, config = defaultDiscovery) => discoverIntents(state, config, now)

function start(state: State, agentId = 'mia') {
  const session: Session = {
    id: 'S' + state.sessions.length,
    agentId,
    status: 'active',
    channel: 'chat',
    createdAt: now,
    updatedAt: now,
    name: '真实姓名不会出现在报告',
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  return session
}
function ask(session: Session, text: string, intent: Partial<Intent> = {}, time = now) {
  const id = 'm' + session.messages.length
  session.messages.push(
    { id, role: 'user', text, createdAt: time },
    { id: 'r' + id, turnId: id, role: 'assistant', text: '回复中不应提取任何关键词', createdAt: time },
  )
  const item: Intent = {
    id: 'i' + id,
    messageId: id,
    type: 'unknown',
    status: 'unknown',
    confidence: 0,
    createdAt: time,
    risk: 'low',
    revision: 1,
    entities: {},
    ...intent,
  }
  session.intents.push(item)
  return item
}
function label(state: State, session: Session, intent: Intent, expected: string) {
  const issue = {
    id: 'issue-' + session.id + intent.id,
    sessionId: session.id,
    messageId: intent.messageId,
    agentId: session.agentId,
    cause: 'intent' as const,
    expected,
    observed: intent.type,
    text: '案例内容不会进关键词',
    status: 'open' as const,
    owner: '',
    outcome: '',
    notes: '',
    createdAt: now,
    updatedAt: now,
    createdBy: 'admin',
    updatedBy: 'admin',
  }
  ;(state.badCases ??= []).push(issue)
  return issue
}

test('同一需求倒装、口语和英文归一，未知产品也可发现，默认需三个轮次且跨会话', () => {
  const state = seed(false)
  const sets = [
    ['发票怎么开', '怎么开发票', '我想开个发票'],
    ['能修改收件人吗', '收件人怎么改', '帮我更改一下收件人'],
    ['怎么激活雾松徽章', '雾松徽章如何激活', '想激活雾松徽章'],
    ['How can I change my recipient?', 'please modify the recipient', 'I want to update my recipient.'],
    ['How do I obtain an invoice?', 'Please get me an invoice', 'Can I get my invoice?'],
  ]
  for (const phrases of sets) for (const phrase of phrases) ask(start(state), phrase)
  const one = start(state)
  for (let n = 0; n < 20; n++) ask(one, '如何重置星海积分')
  const before = structuredClone(state)
  const report = scan(state)
  assert.equal(report.scanned, 35)
  assert.equal(report.candidates, 35)
  assert.equal(report.qualified, 5)
  assert.equal(report.truncated, false)
  assert.deepEqual(state, before)
  const groups = report.groups
  assert.ok(groups.find((g) => g.title === '开具发票')?.keywords.includes('发票怎么开'))
  assert.ok(groups.find((g) => g.title === '修改收件人')?.keywords.includes('收件人怎么改'))
  assert.ok(groups.some((g) => g.title === '激活雾松徽章'))
  assert.ok(groups.some((g) => g.title === 'change recipient'))
  assert.ok(groups.some((g) => g.title === 'get invoice'))
  assert.ok(groups.every((g) => g.count === 3 && g.sessions === 3 && g.unmatched === 3))
  state.sessions.reverse()
  assert.deepEqual(scan(state), report)
})

const requests = [
  {
    title: '开具发票',
    type: 'invoice.create',
    texts: [
      '发票怎么开',
      '怎么开发票',
      '我想开个发票',
      '请帮我开张发票',
      '可以开一张发票吗',
      '开具发票',
      '发票如何开具',
    ],
  },
  {
    title: '下载发票',
    type: 'invoice.download',
    texts: ['下载发票', '如何下载发票', '发票怎么下载', '我想下载一下发票', '发票如何下载'],
  },
  {
    title: '修改收件人',
    type: 'recipient.update',
    texts: ['能修改收件人吗', '收件人怎么改', '帮我更改一下收件人', '如何修改收件人', '更改收件人'],
  },
  {
    title: '查询收件人',
    type: 'recipient.query',
    texts: ['查看收件人', '收件人怎么查', '我想查询收件人', '收件人如何查看'],
  },
]

function replayDrafts() {
  const state = seed(false)
  for (const { texts } of requests) for (const text of texts) ask(start(state), text)
  const { groups } = scan(state)
  assert.equal(groups.length, requests.length)
  for (const { title, type, texts } of requests) {
    const group = groups.find((g) => g.title === title)!
    assert.equal(group.count, texts.length, title)
    assert.ok(!group.keywords.some((word) => word === '发票' || word === '收件人'))
    state.rules.push({
      id: type,
      type,
      name: title,
      keywords: group.keywords,
      priority: 50,
      enabled: true,
      risk: 'low',
      capabilityId: '',
    })
  }
  return state
}

test('发现的四组关键词同时启用，21 个同名对象的请求在真实预览中只匹配所需动作', () => {
  const state = replayDrafts()
  const types = (text: string) => planPreview(state, 'mia', text).intents.map((i) => i.type)
  for (const { type, texts } of requests)
    for (const text of texts) assert.deepEqual(types(text), [type], text)
  for (const text of ['发票', '收件人', '补开发票']) assert.deepEqual(types(text), ['unknown'], text)
  assert.deepEqual(types('请开具发票，并下载发票').sort(), ['invoice.create', 'invoice.download'])
  assert.deepEqual(types('开发票，查看收件人').sort(), ['invoice.create', 'recipient.query'])
  state.rules = state.rules.filter((rule) => rule.type !== 'invoice.download')
  state.rules.find((r) => r.type === 'invoice.create')!.keywords.push('发票') // Pre-existing broad rule
  const { groups } = scan(state)
  assert.equal(groups.find((g) => g.title === '开具发票')?.ruleId, 'invoice.create')
  assert.equal(groups.find((g) => g.title === '下载发票')?.ruleId, undefined)
})

test('否定仅排除对应的动作，后续请求、明确的否定规则和补开仍可独立命中', () => {
  const state = replayDrafts()
  const types = (text: string) => planPreview(state, 'mia', text).intents.map((i) => i.type)
  const create = state.rules.find((rule) => rule.type === 'invoice.create')!
  create.capabilityId = 'order.cancel'
  for (const text of [
    '不要开发票',
    '不需要帮我开一张发票',
    '请勿开票',
    '我不开票',
    '别下载发票',
    '不要更改收件人',
  ]) {
    const plans = planTurn(state, 'mia', text)
    assert.deepEqual(
      plans.map((p) => p.intent.type),
      ['unknown'],
      text,
    )
    assert.ok(plans.every((p) => !p.calls.length))
  }
  assert.deepEqual(types('不要下载发票，请开发票'), ['invoice.create'])
  assert.deepEqual(types('不要开票，发票如何下载'), ['invoice.download'])
  assert.deepEqual(types('不要再下载发票，还是下载发票吧'), ['invoice.download'])
  assert.deepEqual(types('能不能开票'), ['invoice.create'])
  const [inquiry] = planTurn(state, 'mia', '能不能开票')
  assert.equal(inquiry.intent.status, 'blocked')
  assert.deepEqual(inquiry.calls, [])
  assert.match(inquiry.intent.reason!, /业务咨询/)
  assert.deepEqual(types('分别下载发票'), ['invoice.download'])
  for (const [type, word] of [
    ['invoice.replace', '补开发票'],
    ['invoice.decline', '不要开票'],
  ]) {
    state.rules.push({ ...create, id: type, type, keywords: [word], capabilityId: '' })
    assert.deepEqual(types(word), [type])
  }
})

test('单组表达保留标准动作与别名，最多八个，顺序与会话加载顺序无关', () => {
  const state = seed(false)
  for (const q of ['怎么', '怎样', '如何', '该怎么', '要如何', '怎么才能', '如何才能']) {
    for (const verb of ['开', '开具']) ask(start(state), '发票' + q + verb)
  }
  const report = scan(state)
  const [group] = report.groups
  assert.equal(group.count, 14)
  assert.equal(group.keywords.length, 8)
  assert.deepEqual(group.keywords.slice(0, 3), ['开具发票', '开发票', '开票'])
  state.sessions.reverse()
  assert.deepEqual(scan(state), report)
})

test('同词不同动作、否定、退款与退货、智能体之间互不借量', () => {
  const state = seed(false)
  const phrases = [
    '怎么开发票',
    '怎么下载发票',
    '申请退款',
    '申请退货',
    '不要退款',
    '无法退款',
    'cancel order',
    'do not cancel order',
  ]
  for (const text of phrases) for (let i = 0; i < 3; i++) ask(start(state), text)
  for (let i = 0; i < 2; i++) ask(start(state, 'different'), '怎么开发票')
  const first = scan(state)
  assert.equal(first.qualified, phrases.length)
  assert.ok(first.groups.every((g) => g.agentId === 'mia' && g.count === 3))
  assert.equal(first.groups.find((g) => g.title === '退款')?.ruleId, 'order.refund')
  assert.equal(first.groups.find((g) => g.title === '不要退款')?.ruleId, undefined)
  ask(start(state, 'different'), '发票怎么开')
  const next = scan(state)
  assert.equal(next.qualified, phrases.length + 1)
  assert.equal(new Set(next.groups.map((g) => g.id)).size, next.qualified)
  assert.ok(first.groups.every((g) => next.groups.some((x) => x.id === g.id)))
})

test('多意图每轮只计一次，人工纠正优先于未匹配和低置信，人审标签不串会话或覆盖当前规则', () => {
  const state = seed(false)
  const add = (confidence: number) => {
    const s = start(state)
    const i = ask(s, '如何查询星光余额', {
      type: 'order.query',
      ruleId: 'order.query',
      status: 'completed',
      confidence,
    })
    return { s, i }
  }
  const { s, i } = add(0.25)
  s.intents.push({ ...i, id: 'extra', type: 'unknown', status: 'unknown', confidence: 0 })
  label(state, s, i, 'order.query → logistics.query')
  const different = add(0.9)
  label(state, different.s, different.i, 'logistics.query')
  const pending = add(0.1)
  label(state, pending.s, pending.i, '') // An automatic issue with no human label.
  const mixed = add(0.2)
  mixed.s.intents.push({ ...mixed.i, id: 'unknown', type: 'unknown', status: 'unknown', confidence: 0 })
  add(0.649)
  const boundary = add(0.65)
  label(state, boundary.s, boundary.i, 'order.query')
  const good = add(0.9)
  state.badCases!.push({ ...state.badCases![0], sessionId: good.s.id, cause: 'action' })
  const { groups, scanned, candidates } = scan(state)
  assert.equal(scanned, 7)
  assert.equal(candidates, 5)
  const [g] = groups
  assert.deepEqual(
    [g.count, g.corrected, g.unmatched, g.lowConfidence, g.ruleId],
    [5, 2, 1, 2, 'logistics.query'],
  )
  assert.equal(scan(state, { ...defaultDiscovery, includeLowConfidence: false }).groups[0].count, 3)
  state.rules.find((r) => r.type === 'logistics.query')!.enabled = false
  assert.equal(scan(state).groups[0].ruleId, undefined)
  delete state.badCases
  assert.equal(scan(state).groups[0].ruleId, 'order.query')
})

test('只扫描窗口内有正式输入、关联回复与最终识别的真实轮次，排除生成中、仿真、附和、失配引用', () => {
  const state = seed(false)
  const since = now - defaultDiscovery.lookbackDays * 86400000
  const valid = start(state)
  ask(valid, '怎么开发票', {}, since)
  ask(valid, '发票怎么开', {}, since + 1)
  ask(start(state), '我想开个发票')
  ask(valid, '怎么开发票', {}, since - 1)
  ask(valid, '怎么开发票', {}, now + 1)
  for (const patch of [{ demo: true }, { sandbox: true }, { simulation: { delayMs: 0, fail: false } }]) {
    const fake = start(state)
    Object.assign(fake, patch)
    ask(fake, '怎么开发票')
  }
  for (const status of ['provisional', 'cancelled', 'executing', 'waiting_approval'])
    ask(valid, '怎么开发票', { status })
  for (const text of ['好的', '嗯嗯', 'OK', '是啊', '？', '谢谢！', '你好', '']) ask(valid, text)
  state.interruption.backchannels.push('是啊')
  ask(valid, '怎么开发票', { messageId: 'nonexistent' })
  const waiting = ask(valid, '怎么开发票')
  valid.pendingReply = { turnId: waiting.messageId!, startedAt: now, text: '处理中' }
  ask(valid, '怎么开发票')
  valid.messages.at(-1)!.streaming = true
  ask(valid, '怎么开发票')
  valid.messages.pop()
  ask(valid, '怎么开发票')
  valid.messages.at(-1)!.turnId = 'stale'
  const result = scan(state)
  assert.deepEqual([result.scanned, result.candidates, result.qualified], [3, 3, 1])
  assert.equal(result.groups[0].lastAt, now)
  assert.equal(result.groups[0].sessions, 2)
})

test('打断后的部分文本、历史附和词、等待执行的任务不能伪装成终态，同名消息按会话隔离', () => {
  const state = seed(false)
  for (let index = 0; index < 7; index++) {
    const session = start(state)
    const intent = ask(session, '能帮我开一张发票吗')
    if (index === 0) {
      state.tasks.push({
        id: 'waiting',
        sessionId: session.id,
        intentId: intent.id,
        capabilityId: 'test',
        status: 'queued',
        input: {},
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
    } else if (index <= 3) {
      state.events.push({
        id: 'e' + index,
        sessionId: session.id,
        tenantId: 'default',
        version: 1,
        time: now,
        traceId: 'same',
        type: ['', 'runtime.interrupted', 'runtime.recovered', 'interaction.backchannel'][index],
        data: { messageId: intent.messageId, turnId: intent.messageId, generation: true },
      })
    }
  }
  const report = scan(state)
  assert.equal(report.scanned, 3)
  assert.deepEqual(
    report.groups[0].samples.map((m) => m.sessionId),
    ['S4', 'S5', 'S6'],
  )
})

test('仅持久化去标识关键词及可回查的样本引用，每组至多保留最近五轮', () => {
  const state = seed(false)
  const questions = [
    '请问发票怎么开，手机号 13812345678',
    '开发票，订单号 SC20260518',
    '怎么开发票 客服@example.org',
    '怎么开发票 alice.private+test@example.org',
    '开个发票 ４４４５５５６６６',
    '订单号 400-123456，开发票',
    '我叫张三，发票怎么开？',
    '怎么开发票，https://private.example.com/personal?ticket=9784',
    '怎么开发票，api_key:sk-fake-PRIVATE',
  ]
  questions.forEach((q, n) => ask(start(state), q, {}, now - n))
  const report = scan(state)
  assert.equal(report.qualified, 1)
  const [group] = report.groups
  assert.equal(group.count, questions.length)
  assert.deepEqual(
    group.samples.map((s) => s.sessionId),
    ['S0', 'S1', 'S2', 'S3', 'S4'],
  )
  for (const sample of group.samples) {
    assert.deepEqual(Object.keys(sample).sort(), ['messageId', 'reason', 'sessionId'])
    assert.ok(
      state.sessions
        .find((s) => s.id === sample.sessionId)
        ?.messages.some((m) => m.id === sample.messageId && m.role === 'user'),
    )
  }
  assert.doesNotMatch(
    JSON.stringify(report),
    /手机号|客服|example|138123|20260518|444555|123456|张三|private|api_key|https|回复中|真实姓名/i,
  )
  for (const text of ['收件人是王小星', '我住在白云路八号', 'my name is Kit Example', 'x'.repeat(12000)])
    for (let i = 0; i < 3; i++) ask(start(state), text)
  assert.deepEqual(scan(state).groups, report.groups)
})

test('两万轮独立词组按整组计数后仅返回高频四十项，频次相同按近期排序', (t) => {
  const state = seed(false)
  const sessions = [start(state), start(state), start(state)]
  const term = (i: number) => '星光' + String.fromCharCode(0x6000 + (i >> 7), 0x6000 + (i & 127)) + '权益'
  for (let i = 0; i < 20000; i++) ask(sessions[0], '怎么激活' + term(i), {}, now - 30000 + i)
  for (let i = 0; i < 60; i++)
    for (const s of sessions.slice(1)) ask(s, '如何激活' + term(i), {}, now - 100 + i)
  for (let i = 0; i < 8; i++) ask(sessions[1], '怎么激活' + term(0), {}, now - 1000)
  const startTime = performance.now()
  const report = scan(state)
  t.diagnostic('20128 turns, 20000 terms: ' + (performance.now() - startTime).toFixed(1) + ' ms')
  assert.equal(report.scanned, 20128)
  assert.equal(report.qualified, 60)
  assert.equal(report.groups.length, 40)
  assert.equal(report.truncated, true)
  assert.equal(report.groups[0].count, 11)
  assert.equal(report.groups[0].sessions, 3)
  assert.equal(report.groups[0].samples.length, 5)
  assert.equal(report.groups[1].lastAt, now - 41)
  assert.ok(report.groups.every((g, n) => !n || g.count <= report.groups[n - 1].count))
})

test('前四十组均已处理时待确认组仍能进入，已删除规则和过期处置恢复为待确认', () => {
  const state = seed(false)
  const label = (i: number) => '激活星光' + String.fromCharCode(0x6100 + i) + '徽章'
  const rooms = [start(state), start(state), start(state)]
  for (let i = 0; i < 42; i++) {
    for (const s of rooms) ask(s, label(i), {}, now - i)
    if (i < 40) ask(rooms[0], label(i), {}, now - i)
  }
  const before = scan(state)
  assert.equal(before.qualified, 42)
  assert.equal(before.groups.length, 40)
  assert.ok(before.groups.every((g) => g.count === 4))
  const reviews: DiscoveryReview[] = before.groups.map((g, n) => ({
    id: g.id,
    by: 'admin',
    at: now,
    ...(n % 2 ? { status: 'assigned' as const, ruleId: state.rules[0].id } : { status: 'ignored' as const }),
  }))
  state.intentDiscovery = { revision: 1, config: defaultDiscovery, reviews }
  const after = scan(state)
  assert.equal(after.qualified, 42)
  assert.equal(after.groups.length, 40)
  assert.equal(after.truncated, true)
  assert.deepEqual(after.groups.slice(0, 38), before.groups.slice(0, 38))
  assert.deepEqual(
    after.groups.slice(38).map((g) => g.title),
    [label(40), label(41)],
  )
  // These two would otherwise lose out to higher-ranked, valid decisions.
  reviews[38].at = now - state.settings.retentionDays * 86400000 - 1
  reviews[39].ruleId = 'deleted'
  const restored = scan(state)
  assert.deepEqual(
    restored.groups.slice(-4).map((g) => g.title),
    [38, 39, 40, 41].map(label),
  )
  assert.deepEqual(restored.groups.slice(0, 36), before.groups.slice(0, 36))
})

test('英文归类保留具体动作和限定词，同时启用后区分开具、下载和修改，排除否定及子串', () => {
  const groups = [
    {
      type: 'invoice.create',
      title: 'get invoice',
      texts: [
        'How do I obtain an invoice?',
        'Please get me an invoice',
        'Can I get my invoice?',
        'Could you issue an invoice?',
        'I want to request an invoice',
        'get invoice',
        'issue the invoice',
      ],
    },
    {
      type: 'invoice.download',
      title: 'download invoice',
      texts: [
        'download invoice',
        'Download the invoice',
        'How do I download my invoice?',
        'can I download an invoice',
        'please download invoices',
      ],
    },
    {
      type: 'recipient.update',
      title: 'change recipient',
      texts: [
        'I want to update my recipient.',
        'Please modify the recipient',
        'How can I change my recipient?',
        'change recipient',
      ],
    },
  ]
  const state = seed(false)
  for (const { texts } of groups) for (const text of texts) ask(start(state), text)
  const report = scan(state)

  for (const { type, title } of groups) {
    const topic = report.groups.find((g) => g.title === title)
    assert.ok(topic)
    assert.ok(!topic.keywords.includes('invoice'))
    state.rules.push({
      id: type,
      type,
      keywords: topic.keywords,
      enabled: true,
      name: title,
      priority: 50,
      risk: 'low',
      capabilityId: '',
    })
  }
  const types = (text: string) =>
    planPreview(state, 'mia', text)
      .intents.map((i) => i.type)
      .sort()
  for (const { texts, type } of groups) for (const text of texts) assert.deepEqual(types(text), [type], text)
  for (const text of [
    'invoice',
    'invoice history',
    'forget invoice',
    'target invoice',
    'issue the invoiceXYZ',
    'reissue the invoice',
    'download invoiceable',
    'a billing issue with my invoice',
    'Do not issue an invoice',
    'Please don’t download my invoice',
    'I can’t download an invoice',
    "I didn't request an invoice",
    'Never get invoice',
    "I don't want to download invoice",
    'Could you not get my invoice?',
    "I didn't ask you to issue an invoice",
    'Don’t refund SC20260518',
    "Don't refund SC20260518",
    "I don't want to refund SC20260518",
  ])
    assert.deepEqual(types(text), ['unknown'], text)
  assert.deepEqual(types('Please do not issue an invoice, download the invoice instead'), [
    'invoice.download',
  ])
  assert.deepEqual(types('get invoice and download invoice'), ['invoice.create', 'invoice.download'])
  assert.deepEqual(types('do not download invoice, please download invoice'), ['invoice.download'])
  assert.deepEqual(types("don't get invoice, check order status"), ['order.query'])
})

// Session order is the recorded execution order. Deliberately make the first
// intent low-confidence and use a known keyword to exercise both fallbacks.
const order = 'order.query',
  logistics = 'logistics.query',
  refund = 'order.refund'
function correctedTurn(state: State, actual: string[], expected: string[], at = now) {
  const s = start(state)
  const lead = ask(s, '帮我查一下订单', { type: actual[0], status: 'completed', confidence: 0.31 }, at)
  for (const [i, type] of actual.slice(1).entries())
    s.intents.push({ ...lead, id: 'i-' + i, type, confidence: 0.8 })
  return label(state, s, lead, expected.join(' → '))
}

test('多识别、顺序、重复与多处纠错不向正确意图投票，也不会由低置信和词面兜底', () => {
  const cases: [string[], string[], string][] = [
    [[order, logistics, refund], [order, logistics], 'extra'],
    [[order, refund, logistics], [order, logistics], 'extra'],
    [[refund, order, logistics], [order, logistics], 'extra'],
    [[order, order, logistics], [order, logistics], 'extra'],
    [[logistics, order], [order, logistics], 'order'],
    [[logistics, order], [order], 'order'],
    [[order, logistics], [order, order, logistics], 'missing'],
    [[order], [order, logistics, refund], 'missing'],
    [[logistics, refund], [order, logistics], 'mixed'],
  ]
  for (const [actual, expected, kind] of cases) {
    const state = seed(false)
    for (let n = 0; n < 3; n++) correctedTurn(state, actual, expected)
    const report = scan(state)
    const [g] = report.groups
    assert.equal(g?.corrected, 3)
    assert.equal(g.ruleId, undefined, actual.join(' → ') + ' / ' + expected.join(' → '))
    assert.equal(g.lowConfidence, 0)
    assert.deepEqual(g.corrections, { [kind]: 3 })
    assert.equal(report.candidates, 3)
    assert.ok(g.samples.every((sample) => sample.reason === 'corrected'))
    assert.equal(g.ruleId, scan(state, { ...defaultDiscovery, includeLowConfidence: false }).groups[0].ruleId)
  }
})

test('缺失、替换只投给唯一缺少的目标，单标签仍只对首意图，清晰纠错优先于其他低置信轮次', () => {
  const state = seed(false)
  for (let i = 0; i < 6; i++)
    ask(start(state), '帮我查一下订单', { type: order, status: 'completed', confidence: 0.1 })
  correctedTurn(state, [order, refund], [order, logistics, refund])
  correctedTurn(state, [order, refund], [order, logistics])
  correctedTurn(state, [order, 'unknown'], [order, logistics])
  correctedTurn(state, [order, refund], [order])
  const [group] = scan(state).groups
  assert.equal(group.ruleId, logistics)
  assert.deepEqual(group.corrections, { missing: 2, replace: 1 })
  assert.equal(group.corrected, 3)
  assert.equal(group.lowConfidence, 7)
  assert.equal(group.count, 10)
  state.sessions.reverse()
  assert.equal(scan(state).groups[0].ruleId, logistics)
  state.rules.find((r) => r.id === logistics)!.enabled = false
  assert.equal(scan(state).groups[0].ruleId, undefined)
})

test('校验依据覆盖代表问法之外的纠错，顺序变化、备注和规则词表更新均不伪造成员变化', () => {
  const state = seed(false)
  const first = correctedTurn(state, [order], [order, refund], now - 500)
  for (let i = 0; i < 6; i++) correctedTurn(state, [order], [order, logistics], now - i)
  const before = scan(state).groups[0]
  assert.match(before.evidence!, /^[a-f0-9]{64}$/)
  assert.equal(before.samples.length, 5)
  assert.equal(before.ruleId, logistics)
  assert.ok(!before.samples.some((s) => s.sessionId === first.sessionId))
  state.sessions.reverse()
  first.notes = '不应参与扫描的私有备注'
  state.rules[0].keywords.push('新词')
  assert.equal(scan(state).groups[0].evidence, before.evidence)
  first.expected = order + ' → ' + logistics
  const edited = scan(state).groups[0]
  assert.deepEqual({ ...edited, evidence: undefined }, { ...before, evidence: undefined })
  assert.notEqual(edited.evidence, before.evidence)
  assert.ok(!JSON.stringify(edited).includes(first.notes))
  assert.deepEqual(discoverIntents(state, defaultDiscovery, now, before.id).groups, [edited])
  assert.deepEqual(discoverIntents(state, defaultDiscovery, now, 'e'.repeat(24)).groups, [])
})

test('人工纠正目标票数相同或混合顺序分歧，不会回退到同名表达', () => {
  const state = seed(false)
  correctedTurn(state, [order], [order, refund])
  correctedTurn(state, [order], [order, logistics])
  correctedTurn(state, [order, logistics], [logistics, order])
  const group = scan(state).groups[0]
  assert.deepEqual(group.corrections, { missing: 2, order: 1 })
  assert.equal(group.ruleId, undefined)
  state.sessions.reverse()
  assert.deepEqual(scan(state).groups, [group])
})

test('同一组低置信轮次即使数量和实际路径未变，低置信意图变化也需重新核对', () => {
  const state = seed(false)
  const rooms = [start(state), start(state), start(state)]
  for (const s of rooms) {
    const first = ask(s, '查询物流', { type: order, status: 'completed', confidence: 0.1 })
    s.intents.push({ ...first, id: 'second', type: logistics, confidence: 0.8 })
  }
  const group = scan(state).groups[0]
  assert.equal(group.ruleId, order)
  for (const s of rooms) {
    s.intents[0].confidence = 0.9
    s.intents[1].confidence = 0.2
  }
  const after = scan(state).groups[0]
  assert.deepEqual(after.samples, group.samples)
  assert.equal(after.ruleId, logistics)
  assert.notEqual(after.evidence, group.evidence)
})

test('相同问法只共享词法结果，两个智能体追加的变体、标注和建议不互串', () => {
  const state = seed(false)
  const build = (agent: string, variant: string, target: string) => {
    for (const text of ['发票怎么开', variant, '发票怎么开']) {
      const s = start(state, agent)
      const lead = ask(s, text)
      label(state, s, lead, target)
    }
  }
  build('mia', '发票如何开', order)
  build('other', '发票怎样开', logistics)
  const report = scan(state)
  assert.equal(report.groups.length, 2)
  for (const g of report.groups) {
    const first = g.agentId === 'mia'
    assert.equal(g.ruleId, first ? order : logistics)
    assert.equal(g.corrected, 3)
    assert.ok(g.keywords.includes('发票怎么开'))
    assert.ok(g.keywords.includes(first ? '发票如何开' : '发票怎样开'))
    assert.ok(!g.keywords.includes(first ? '发票怎样开' : '发票如何开'))
  }
  state.sessions.reverse()
  assert.deepEqual(scan(state), report)
  state.interruption.backchannels.push('发票怎么开')
  assert.equal(scan(state).groups.length, 0)
})

test('重复命中、不可归组的问法和缓存换批仍逐轮计数，组内证据与会话顺序无关', () => {
  const state = seed(false)
  for (let i = 0; i < 3; i++) {
    const s = start(state)
    ask(s, '查询订单')
    ask(s, '订单号：1234567890')
    ask(s, '订单号：1234567890')
    for (let n = 0; n < 300; n++) ask(s, '激活星光' + String.fromCharCode(0x6000 + n) + '权益')
    ask(s, '查询订单')
  }
  const report = scan(state)
  assert.equal(report.scanned, 912)
  assert.equal(report.candidates, 906)
  assert.equal(report.groups[0].count, 6)
  assert.equal(report.groups[0].samples.length, 5)
  state.sessions.reverse()
  assert.deepEqual(scan(state), report)
})
