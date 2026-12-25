import assert from 'node:assert/strict'
import { test } from 'node:test'
import { credential, environment } from './httpFixture.ts'
import type { State, TurnReview } from '../shared.ts'

const endpoint = '/quality/review'
const pass = (sessionId: string, messageId: string) => ({
  sessionId,
  messageId,
  action: 'pass',
  expectedAt: null,
})

test('运营复核即时推送给管理人员，客户和坐席不接收复核记录或额外通知', async (t) => {
  const { admin, account, guest } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  const customer = await account('customer')
  const { id } = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + id + '/messages'
  await guest.call(path, { text: '查订单 SC20260519' })
  const before: State = await admin.call('/state')
  const session = before.sessions[0]
  const input = session.messages.find((m) => m.role === 'user')!
  const request = pass(id, input.id)
  for (const client of [guest, agent, customer]) await client.call(endpoint, request, 403)
  const streams = await Promise.all([admin, operator, guest, agent].map((c) => c.events()))
  try {
    for (const live of streams) assert.equal((await live.read()).type, 'snapshot')
    const { review }: { review: TurnReview } = await operator.call(endpoint, request)
    assert.equal(review.by, 'operator')
    assert.ok(Number.isSafeInteger(review.at) && review.at > 0)
    const reviewed = { ...session, turnReviews: { [input.id]: review } }
    for (const stream of streams.slice(0, 2)) {
      const patch = await stream.read()
      assert.equal(patch.type, 'patch')
      assert.deepEqual(patch.data, { sessions: [reviewed], events: [], tasks: [] })
    }
    const after: State = await admin.call('/state')
    assert.deepEqual(after.sessions[0], reviewed)
    assert.deepEqual(after.events, before.events)
    for (const viewer of [guest, agent, customer]) {
      const state = await viewer.call('/state')
      assert.ok(!JSON.stringify(state).includes('turnReviews'))
      await viewer.call(endpoint, { ...request, action: 'undo', expectedAt: review.at }, 403)
    }
    // Staff have already received the review batch. The first customer and
    // desk update must still be the next business message, not a review.
    await guest.call(path, { text: '营业时间' })
    for (const stream of streams.slice(2)) {
      const patch = await stream.read()
      assert.equal(patch.type, 'patch')
      assert.ok(patch.data.sessions[0].messages.some((m: { text: string }) => m.text === '营业时间'))
      assert.ok(!JSON.stringify(patch.data).includes('turnReviews'))
    }
    for (const viewer of [guest, agent]) {
      const live = await viewer.events()
      try {
        assert.ok(!JSON.stringify((await live.read()).data).includes('turnReviews'))
      } finally {
        await live.cancel()
      }
    }
  } finally {
    await Promise.all(streams.map((s) => s.cancel()))
  }
})

test('版本冲突、撤销与重启保持一致，不干扰下一轮语音预识别的链路归属', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id
  await guest.call(path + '/messages', { text: '你好' })
  const state = async (): Promise<State> => admin.call('/state')
  const input = (await state()).sessions[0].messages[0]
  const body = pass(id, input.id)
  await guest.call(path + '/partial', { text: '查物流' })
  const provisional = await state()
  const trace = provisional.events.find((e) => e.type === 'asr.partial.received')!.traceId
  const { review } = await admin.call(endpoint, body)
  assert.equal(review.by, 'admin')
  assert.deepEqual((await operator.call(endpoint, body, 409)).review, review)
  assert.deepEqual((await operator.call(endpoint, { ...body, expectedAt: review.at })).review, review)
  assert.deepEqual((await state()).events, provisional.events)
  await guest.call(path + '/messages', { text: '查物流 SC20260519' })
  const after = await state()
  assert.equal(after.events.findLast((e) => e.type === 'message.received')?.traceId, trace)
  await reopenWorkspace()
  assert.deepEqual((await state()).sessions[0].turnReviews, { [input.id]: review })
  const undo = { ...body, action: 'undo', expectedAt: review.at }
  const live = await operator.events()
  try {
    assert.deepEqual((await live.read()).data.sessions[0].turnReviews[input.id], review)
    assert.deepEqual(await operator.call(endpoint, undo), { review: null })
    const patch = await live.read()
    assert.equal(patch.type, 'patch')
    assert.equal(patch.data.sessions[0].turnReviews, undefined)
    assert.deepEqual(patch.data.events, [])
  } finally {
    await live.cancel()
  }
  assert.equal((await admin.call(endpoint, undo, 409)).review, null)
  const second = (await operator.call(endpoint, body)).review
  assert.ok(second.at > review.at)
  assert.deepEqual((await admin.call(endpoint, undo, 409)).review, second)
  await admin.call(endpoint, { ...undo, expectedAt: second.at })
  await reopenWorkspace()
  assert.equal((await state()).sessions[0].turnReviews, undefined)
  assert.deepEqual((await state()).events, after.events)
})

test('从执行事件收录 Badcase 时原子撤销该轮通过标记，保留其他轮并拒绝再次通过', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  for (const text of ['查订单 SC20260519', '营业时间'])
    await guest.call('/sessions/' + id + '/messages', { text })
  const before: State = await admin.call('/state')
  const [a, b] = before.sessions[0].messages.filter((m) => m.role === 'user')
  const first = pass(id, a.id)
  await admin.call(endpoint, first)
  const { review } = await admin.call(endpoint, pass(id, b.id))
  const live = await admin.events()
  try {
    assert.equal(Object.keys((await live.read()).data.sessions[0].turnReviews).length, 2)
    const issue = await admin.call(
      '/badcases',
      {
        eventId: before.events.find((e) => e.type === 'execution.completed')!.id,
        cause: 'answer',
        status: 'open',
        expected: 'order.query',
        owner: '',
        outcome: '',
        notes: '',
      },
      201,
    )
    const patch = await live.read()
    assert.equal(patch.type, 'patch')
    assert.deepEqual(patch.data.sessions[0].turnReviews, { [b.id]: review })
    assert.equal(patch.data.sessions[0].updatedAt, before.sessions[0].updatedAt)
    assert.equal(patch.data.badCases[0].messageId, a.id)
    assert.equal(patch.data.events.length, 1)
    assert.equal(patch.data.events[0].type, 'config.badcase.created')
    assert.equal((await admin.call(endpoint, first, 409)).id, issue.id)
  } finally {
    await live.cancel()
  }
  await reopenWorkspace()
  assert.deepEqual((await admin.call('/state')).sessions[0].turnReviews, { [b.id]: review })
  await admin.call(endpoint, first, 409)
})

test('校验租户、会话与真实客户消息，纯附件可复核，拒绝代填操作人和缺少版本', async (t) => {
  const { admin, browser, guest } = await environment(t)
  const password = credential()
  await admin.call('/tenants', { slug: 'review-fixture', name: '独立租户', password }, 201)
  const other = browser(false, 'review-fixture')
  await other.call('/auth/login', { name: 'admin', password })
  const { id } = await guest.call('/sessions', {}, 201)
  const another = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', {
    text: '',
    attachments: [{ name: '资料.txt', mime: 'text/plain', url: 'data:text/plain;base64,QQ==' }],
  })
  const state: State = await admin.call('/state')
  const session = state.sessions.find((s) => s.id === id)!
  const body = pass(id, session.messages[0].id)
  const response = session.messages.find((m) => m.role === 'assistant')!
  await admin.call(endpoint, pass(id, response.id), 404)
  await admin.call(endpoint, pass(another.id, body.messageId), 404)
  await admin.call(endpoint, pass(id, 'missing'), 404)
  await admin.call(endpoint, { ...body, expectedAt: undefined }, 400)
  await admin.call(endpoint, { ...body, by: '伪造' }, 400)
  await admin.call(endpoint, { ...body, action: 'reject' }, 400)
  await other.call(endpoint, body, 404)
  await admin.call(endpoint, body)
  assert.ok(!JSON.stringify(await other.call('/state')).includes('turnReviews'))
})

test('继承轮只提供上下文，不接受再次通过、标注或收录', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', name: '原会话' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '你好' })
  const state: State = await admin.call('/state')
  const user = state.sessions.find((s) => s.id === id)!.messages.find((m) => m.role === 'user')!
  const child = await admin.call('/sessions/' + id + '/fork', { messageId: user.id }, 201)
  const copy = child.messages.find((m: { role: string }) => m.role === 'user')
  assert.ok(copy.inherited)
  const source = { sessionId: child.id, messageId: copy.id }
  await admin.call(endpoint, pass(child.id, copy.id), 404)
  await admin.call(
    '/training',
    {
      input: { source, prompt: user.text, label: { kind: 'sft', response: '你好' }, note: '' },
      previous: null,
    },
    409,
  )
  await admin.call(
    '/badcases',
    { ...source, expected: 'unknown', cause: 'intent', status: 'open', outcome: '', owner: '', notes: '' },
    400,
  )
  await admin.call(endpoint, pass(id, user.id))
})
