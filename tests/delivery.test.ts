import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('创建会话重试按租户内的账号与请求编号去重，修改创建信息时提示冲突', async (t) => {
  const { admin, guest, account } = await environment(t)
  const args = { agentId: 'mia', name: '重试创建', clientSessionId: randomUUID() }
  const [first, again] = await Promise.all([
    admin.call('/sessions', args, 201),
    admin.call('/sessions', args, 201),
  ])
  assert.equal(first.id, again.id)
  await admin.call('/sessions', { ...args, name: '另一位访客' }, 409)
  const other = await account('operator')
  const separate = await other.call('/sessions', args, 201)
  assert.notEqual(first.id, separate.id)
  const customer = await guest.call('/sessions', args, 201)
  assert.notEqual(first.id, customer.id)
  assert.equal((await guest.call('/sessions', args, 201)).id, customer.id)
  assert.equal((await admin.call('/state')).sessions.length, 3)
})

test('并发重试订单申请只建一项待审批任务，同一发送编号不同内容返回冲突', async (t) => {
  const { admin, guest } = await environment(t)
  const s: Session = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + s.id + '/messages'
  const msg = { text: '帮我取消订单 SC20260518', clientMessageId: randomUUID(), expectedStatus: 'active' }
  const replies = await Promise.all(Array.from({ length: 6 }, () => guest.call(path, msg)))
  assert.equal(replies.filter((r) => r.duplicate).length, 5)
  const state: State = await admin.call('/state')
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].status, 'waiting_approval')
  const incoming = state.sessions[0].messages.filter((m) => m.role === 'user')
  assert.equal(incoming.length, 1)
  assert.equal((await guest.call('/state')).sessions[0].messages[0].clientMessageId, msg.clientMessageId)
  await guest.call(path, { ...msg, text: '另一条消息' }, 409)
  await guest.call('/sessions/' + s.id + '/takeover', {})
  assert.equal((await guest.call(path, msg)).duplicate, true)
  await guest.call(path, { ...msg, clientMessageId: randomUUID() }, 409)
})

test('人工会话的附件消息和坐席回复可独立重试，不重复计入未读', async (t) => {
  const { admin, account, guest } = await environment(t)
  const desk = await account('agent')
  const s: Session = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + s.id
  await desk.call(path + '/takeover', {})
  const msg = {
    text: '',
    attachments: [{ name: 'note.txt', mime: 'text/plain', url: 'data:text/plain;base64,bm90ZQ==' }],
    clientMessageId: randomUUID(),
  }
  await guest.call(path + '/messages', msg)
  assert.equal((await guest.call(path + '/messages', msg)).duplicate, true)
  await guest.call(
    path + '/messages',
    { ...msg, attachments: [{ ...msg.attachments[0], name: 'other.txt' }] },
    409,
  )
  const answer = { text: '收到', clientMessageId: msg.clientMessageId }
  await desk.call(path + '/messages', answer)
  await desk.call(path + '/resume', {})
  assert.equal((await desk.call(path + '/messages', answer)).duplicate, true)
  const view: Session = (await admin.call('/state')).sessions[0]
  assert.deepEqual(
    view.messages.filter((m) => m.role !== 'system').map((m) => m.role),
    ['user', 'operator'],
  )
  assert.equal(view.unread, 1)
  const nod = { text: '嗯嗯', clientMessageId: randomUUID() }
  await guest.call(path + '/messages', nod)
  assert.equal((await guest.call(path + '/messages', nod)).duplicate, true)
})

test('关闭工作区再从 SQLite 打开后，重复提交不会再次创建会话、消息或审批', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const create = { channel: 'chat', clientSessionId: randomUUID() }
  const s: Session = await guest.call('/sessions', create, 201)
  const path = '/sessions/' + s.id + '/messages'
  const input = { text: '请帮我取消昨天的订单 SC20260518', clientMessageId: randomUUID() }
  await guest.call(path, input)
  const before: State = await admin.call('/state')
  assert.equal(before.tasks.length, 1)
  assert.equal(before.tasks[0].status, 'waiting_approval')
  await reopenWorkspace()
  assert.equal((await guest.call('/sessions', create, 201)).id, s.id)
  assert.equal((await guest.call(path, input)).duplicate, true)
  const after: State = await admin.call('/state')
  assert.equal(after.sessions.length, 1)
  assert.equal(after.sessions[0].messages.filter((m) => m.role === 'user').length, 1)
  assert.deepEqual(
    after.tasks.map((t) => t.id),
    before.tasks.map((t) => t.id),
  )
})
