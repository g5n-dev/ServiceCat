import test from 'node:test'
import assert from 'node:assert/strict'
import type { EventRecord, Intent, Message, Session, Task } from '../shared.ts'
import { compareSessions } from '../sessionComparison.ts'

const empty = { tasks: [], events: [] }
const message = (id: string, text: string, role: Message['role'] = 'user', turnId?: string): Message => ({
  id,
  text,
  role,
  turnId,
  createdAt: 1,
})
function session(id: string, ...texts: string[]): Session {
  return {
    id,
    name: id,
    channel: 'chat',
    status: 'active',
    agentId: 'agent',
    createdAt: 1,
    updatedAt: 1,
    intents: [],
    messages: texts.map((text, index) => message(id + index, text)),
  }
}
function intent(messageId: string, type: string, status = 'resolved'): Intent {
  return {
    messageId,
    id: messageId + type,
    type,
    status,
    revision: 1,
    risk: 'low',
    confidence: 1,
    entities: {},
    createdAt: 1,
  }
}
function event(sessionId: string, type: string, data: EventRecord['data']): EventRecord {
  return {
    sessionId,
    type,
    data,
    id: sessionId + type,
    tenantId: 'test',
    version: 1,
    time: 1,
    traceId: String(data.turnId),
  }
}

test('ordinal preserves selection and conversation order, attaches delayed responses and excludes unlinked messages', () => {
  const a = session('a', '查订单', '改地址')
  const b = session('b', '查订单')
  a.messages[1].createdAt = 30
  const welcome = message('g', '你好', 'assistant')
  const notice = message('s', '接通', 'system')
  const orphan = message('o', '旧回复', 'operator', 'removed')
  a.messages.unshift(welcome)
  a.messages.push(
    notice,
    message('r2', '请提供地址', 'assistant'),
    message('r1', '已出库', 'operator', 'a0'),
    orphan,
  )
  b.messages.push(message('rb', '已出库', 'operator'))
  const { columns, rows } = compareSessions(empty, [b, a], 'ordinal')
  assert.deepEqual(
    columns.map((c) => c.session.id),
    ['b', 'a'],
  )
  assert.deepEqual(
    columns[1].turns.map((t) => t.ordinal),
    [1, 2],
  )
  assert.deepEqual(columns[1].unlinked, [welcome, notice, orphan])
  assert.deepEqual(
    rows.map((r) => r.cells.map((c) => c?.input.id)),
    [
      ['b0', 'a0'],
      [undefined, 'a1'],
    ],
  )
  assert.deepEqual(
    rows.map((r) => r.differences),
    [[], ['missing']],
  )
  assert.equal(rows[0].cells[1]?.responses[0].id, 'r1')
  assert.equal(rows[1].cells[1]?.responses[0].id, 'r2')
})

test('exact input pairs the nth occurrence across columns and appends unseen inputs in order', () => {
  const a = session('a', '查订单', '再次请求', '查订单', ' 查订单')
  const b = session('b', '查订单', '新问题', '查订单', '查订单')
  const c = session('c', '新问题', '再次请求', '查订单')
  c.messages.push(message('r', '回复', 'assistant', 'c0'))
  const { rows } = compareSessions(empty, [a, b, c], 'input')
  assert.deepEqual(
    rows.map((r) => r.cells.map((t) => t?.input.id)),
    [
      ['a0', 'b0', 'c2'],
      ['a1', undefined, 'c1'],
      ['a2', 'b2', undefined],
      ['a3', undefined, undefined],
      [undefined, 'b1', 'c0'],
      [undefined, 'b3', undefined],
    ],
  )
  assert.deepEqual(rows[4].differences, ['missing', 'reply', 'status'])
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length)
  assert.ok(rows.every((r) => !r.key.includes('查订单')))
})

test('attachments without text stay separate, and download identities do not change input content', () => {
  const a = session('a', '', ' ', '查询', '同名', '类型', '混合')
  const b = session('b', '', ' ', '查询', '同名', '类型', '混合')
  for (const s of [a, b]) {
    for (const m of s.messages) {
      m.attachments = [
        {
          name: '文件.txt',
          mime: 'text/plain',
          url: '/api/sessions/' + s.id + '/messages/' + m.id + '/attachments/0',
        },
      ]
    }
  }
  a.messages[3].attachments![0].url = 'data:text/plain;base64,YQ=='
  b.messages[3].attachments![0].url = 'data:text/plain;base64,Yg=='
  b.messages[4].attachments![0].mime = 'text/html'
  a.messages[5].attachments![0].url = 'data:text/plain;base64,YQ=='
  const { rows } = compareSessions(empty, [a, b], 'input')
  assert.deepEqual(
    rows.map((r) => r.differences),
    [['missing'], ['missing'], [], ['input'], ['input'], [], ['missing'], ['missing']],
  )
})

test('compare ordered intent statuses and full reply sequences, ignoring ids and model timings', () => {
  const a = session('a', '原文', '顺序', '状态', '卡片', '角色', '来源', '一致')
  const b = session('b', '改写', '顺序', '状态', '卡片', '角色', '来源', '一致')
  for (const s of [a, b]) {
    const [one, two] = [intent(s.id + '1', 'order'), intent(s.id + '1', 'refund')]
    s.intents.push(...(s === a ? [one, two] : [two, one]))
    s.intents.push(intent(s.id + '2', 'help', s === a ? 'blocked' : 'resolved'), intent(s.id + '6', 'help'))
    for (const input of [...s.messages]) {
      const response = message('card' + input.id, '结果', 'assistant', input.id)
      response.card = { theme: 'blue', blocks: [{ id: s.id, type: 'text', value: '运输中' }] }
      response.createdAt = s === a ? 10 : 30
      response.model = s.id
      if (input.id === 'b3') response.card.blocks[0].value = '已签收'
      if (input.id === 'b4') response.role = 'operator'
      if (input.id === 'b5') response.source = { title: '文档', scope: 'tenant' }
      s.messages.push(message('first' + input.id, '查询中', 'assistant', input.id), response)
    }
  }
  const { rows } = compareSessions(empty, [a, b], 'ordinal')
  assert.deepEqual(
    rows.map((r) => r.differences),
    [['input'], ['intent'], ['intent', 'status'], ['reply'], ['reply'], ['reply'], []],
  )
})

test('latency excludes missing measurements, preserves genuine zeroes and does not create content differences', () => {
  const a = session('a', '一', '二', '三', '四')
  const b = session('b', '一', '二', '三', '四')
  for (const s of [a, b]) {
    for (const input of [...s.messages])
      s.messages.push(message('reply' + input.id, '相同', 'assistant', input.id))
  }
  a.intents.push(intent('a3', 'order'))
  const task: Task = {
    id: 't',
    intentId: 'a3order',
    sessionId: 'a',
    capabilityId: 'order.query',
    status: 'failed',
    createdAt: 1,
    updatedAt: 2,
    attempts: 1,
    input: {},
  }
  const events = [
    ...[0, 11, 400].map((durationMs, i) => event('a', 'response.generated', { turnId: 'a' + i, durationMs })),
    event('elsewhere', 'response.generated', { turnId: 'a3', durationMs: 10 }),
    event('b', 'model.first_token', { turnId: 'b0', durationMs: 20 }),
  ]
  const { columns, rows } = compareSessions({ events, tasks: [task] }, [a, b], 'ordinal')
  assert.deepEqual(
    columns.map((c) => [c.measured, c.p50, c.p95, c.problems]),
    [
      [3, 11, 400, 1],
      [0, undefined, undefined, 0],
    ],
  )
  assert.deepEqual(
    rows.map((r) => r.differences),
    [[], [], [], ['intent', 'status']],
  )
})

test('empty selections and sessions with only system messages have no invented rows', () => {
  assert.deepEqual(compareSessions(empty, [], 'ordinal'), { columns: [], rows: [] })
  const s = session('empty')
  s.messages.push(message('notice', '已结束', 'system'))
  const { columns, rows } = compareSessions(empty, [s], 'input')
  assert.deepEqual(rows, [])
  assert.deepEqual(columns[0].unlinked, s.messages)
  assert.equal(columns[0].p50, undefined)
  assert.equal(columns[0].measured, 0)
  assert.equal(columns[0].problems, 0)
})
