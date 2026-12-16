import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { environment, credential } from './httpFixture.ts'
import type { BadCase } from '../badcases.ts'
import type { State } from '../shared.ts'

const fields = {
  cause: 'intent',
  status: 'open',
  expected: 'order.query',
  owner: '张雪',
  outcome: '核对发货状态',
  notes: '待确认',
}
test('原始轮次可信，当前租户隔离，管理员和运营以外的角色不能读写', async (t) => {
  const { admin, account, guest, browser, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  const customer = await account('customer')
  const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
  const first = '查订单 SC20260519'
  await guest.call('/sessions/' + id + '/messages', { text: first })
  await guest.call('/sessions/' + id + '/messages', { text: '查物流 SC20260519' })
  const state: State = await admin.call('/state')
  const turns = state.sessions[0].messages.filter((m) => m.role === 'user')
  const event = state.events.find((e) => e.type === 'execution.completed' && e.sessionId === id)!
  assert.ok(event?.taskId)
  const source = { ...fields, eventId: event.id }
  await operator.call('/badcases', { ...source, messageId: turns[1].id }, 400)
  await operator.call('/badcases', { ...source, text: '伪造' }, 400)
  const flagged: BadCase = await operator.call('/badcases', source, 201)
  assert.equal(flagged.text, first)
  assert.equal(flagged.observed, 'order.query')
  assert.equal(flagged.messageId, turns[0].id)
  assert.equal(flagged.createdBy, 'operator')
  const duplicate = await admin.call('/badcases', { ...fields, sessionId: id, messageId: turns[0].id }, 409)
  assert.equal(duplicate.id, flagged.id)
  const next = await admin.call('/badcases', { ...fields, sessionId: id }, 201)
  assert.equal(next.messageId, turns[1].id)
  assert.equal(next.observed, 'logistics.query')
  for (const client of [guest, customer, agent]) {
    await client.call('/badcases', undefined, 403)
    await client.call('/badcases', fields, 403)
    await client.call('/badcases/' + flagged.id + '/retest', { updatedAt: flagged.updatedAt }, 403)
    assert.equal((await client.call('/state')).badCases, undefined)
  }
  const slug = 'qa-' + randomUUID().slice(0, 8)
  const password = credential()
  await admin.call('/tenants', { slug, name: '独立空间', password }, 201)
  const other = browser(false, slug)
  await other.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await other.call('/badcases'), [])
  await other.call('/badcases', source, 400)
  await other.call('/badcases/' + flagged.id, { updatedAt: flagged.updatedAt, owner: '其他' }, 404)
  await reopenWorkspace()
  const saved = await operator.call('/badcases')
  assert.deepEqual(saved, [next, flagged])
})
test('并发更新保护、复测无副作用、重复转正式用例与修改冲突', async (t) => {
  const { admin, account } = await environment(t)
  const ops = await account('operator')
  const manual = { ...fields, agentId: 'mia', text: '取消订单 SC20260518', status: 'closed' }
  const created: BadCase = await admin.call('/badcases', manual, 201)
  const path = '/badcases/' + created.id
  await admin.call('/badcases', { ...manual, text: ' 取消订单    sc20260518 ' }, 409)
  await admin.call(path, { notes: '缺少版本' }, 400)
  const failed: BadCase = await ops.call(path + '/retest', { updatedAt: created.updatedAt })
  assert.equal(failed.passed, false)
  assert.equal(failed.actual, 'order.cancel')
  assert.equal(failed.status, 'fixing')
  await admin.call(path, { updatedAt: created.updatedAt, notes: '过期覆盖' }, 409)
  await admin.call(path + '/promote', { updatedAt: created.updatedAt }, 409)
  const fixed = await admin.call(path, {
    updatedAt: failed.updatedAt,
    expected: 'order.cancel',
    status: 'review',
  })
  assert.equal(fixed.actual, undefined)
  assert.equal(fixed.passed, undefined)
  const pass = await ops.call(path + '/retest', { updatedAt: fixed.updatedAt })
  assert.equal(pass.passed, true)
  const promoted = await ops.call(path + '/promote', { updatedAt: pass.updatedAt })
  const again = await ops.call(path + '/promote', { updatedAt: promoted.updatedAt })
  assert.deepEqual(promoted, again)
  const state: State = await admin.call('/state')
  assert.equal(state.tasks.length, 0)
  assert.equal(state.sessions.length, 0)
  const linked = state.evaluations.filter((e) => e.id === 'bc-' + created.id)
  assert.equal(linked.length, 1)
  assert.equal(linked[0].expected, 'order.cancel')
  assert.equal(state.events.filter((e) => e.type === 'config.badcase.promoted').length, 1)
  const changed = await ops.call(path, { expected: 'order.query', updatedAt: again.updatedAt })
  assert.equal(changed.at, undefined)
  assert.equal(
    (await admin.call('/state')).evaluations.find((e: { id: string }) => e.id === linked[0].id).expected,
    'order.query',
  )
  await admin.call('/evaluations', { ...linked[0], text: '正式测试已单独编辑' })
  await ops.call(path, { expected: 'order.cancel', updatedAt: changed.updatedAt }, 409)
  const current: BadCase[] = await admin.call('/badcases')
  assert.equal(current[0].expected, 'order.query')
})

test('语音片段不会误收录上一轮的文本，纯附件只带入手动复测文字', async (t) => {
  const { admin, guest } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查物流 SC20260519' })
  const partial = '新的问题，转人工'
  await guest.call('/sessions/' + id + '/partial', { text: partial })
  const state: State = await admin.call('/state')
  const event = state.events.find((e) => e.type === 'asr.partial.received')!
  const item: BadCase = await admin.call('/badcases', { ...fields, eventId: event.id, cause: 'voice' }, 201)
  assert.equal(item.text, partial)
  assert.equal(item.messageId, undefined)
  const file = {
    name: '私密附件.txt',
    mime: 'text/plain',
    url: 'data:text/plain;base64,' + Buffer.from('示例附件内容').toString('base64'),
  }
  await guest.call('/sessions/' + id + '/messages', { text: '', attachments: [file] })
  const other: State = await admin.call('/state')
  const message = other.sessions[0].messages.findLast((m) => m.role === 'user')!
  const source = { ...fields, sessionId: id, messageId: message.id }
  await admin.call('/badcases', source, 400)
  const example = await admin.call('/badcases', { ...source, text: '帮忙确认附件的订单信息' }, 201)
  assert.equal(example.messageId, message.id)
  assert(!JSON.stringify(example).includes(file.name))
  assert(!JSON.stringify(example).includes(file.url))
})

test('带语音片段编号的事件只关联同一条链路后续提交的用户消息', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id + '/messages'
  const speechId = randomUUID()
  store.emit('audio.speech.started', id, { speechId })
  store.emit('asr.completed', id, { speechId })
  await guest.call(path, { text: '你好' })
  const text = '查订单 SC20260519'
  await guest.call(path, { text, clientMessageId: speechId })
  await guest.call(path, { text: '查物流 SC20260519' })
  const state: State = await admin.call('/state')
  const turns = state.sessions[0].messages.filter((m) => m.role === 'user')
  const event = state.events.find((e) => e.type === 'audio.speech.started')!
  const source = { ...fields, eventId: event.id, cause: 'voice' }
  await admin.call('/badcases', { ...source, messageId: turns[0].id }, 400)
  const item: BadCase = await admin.call('/badcases', source, 201)
  assert.equal(item.messageId, turns[1].id)
  assert.equal(item.text, text)
  assert.equal(item.observed, 'order.query')
  const asr = state.events.find((e) => e.type === 'asr.completed')!
  const duplicate = await admin.call('/badcases', { ...source, eventId: asr.id }, 409)
  assert.equal(duplicate.id, item.id)
  await guest.call(path, { text: '转人工' })
  const manual = randomUUID()
  store.emit('asr.completed', id, { speechId: manual })
  await guest.call(path, { text: '人工客服请帮我查单', clientMessageId: manual })
  const after: State = await admin.call('/state')
  const speech = after.events.find((e) => e.data.speechId === manual)!
  const handoff = await admin.call('/badcases', { ...source, eventId: speech.id }, 201)
  assert.equal(handoff.messageId, after.sessions[0].messages.at(-1)!.id)
})
