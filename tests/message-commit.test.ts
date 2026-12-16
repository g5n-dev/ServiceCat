import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { EventRecord, Session } from '../shared.ts'
import { environment } from './httpFixture.ts'

async function humanChat(t: TestContext) {
  const env = await environment(t)
  const desk = await env.account('agent')
  const { id }: Session = await env.guest.call('/sessions', {}, 201)
  await desk.call('/sessions/' + id + '/takeover', {})
  const path = '/sessions/' + id + '/messages'
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const row = db.prepare('SELECT body FROM sessions WHERE id=?')
  const events = db.prepare('SELECT body FROM events ORDER BY rowid')
  const read = (): Session => JSON.parse(String(row.get(id)!.body))
  const audit = (): EventRecord[] => events.all().map((e) => JSON.parse(String(e.body)))
  async function reject(role: 'user' | 'operator', send: () => Promise<unknown>) {
    // Reject the audit record after the session row has already been written in the same transaction.
    db.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='message.${role}'
      BEGIN SELECT RAISE(ABORT,'test_message_write_failed'); END`)
    try {
      assert.deepEqual(await send(), { error: 'test_message_write_failed' })
    } finally {
      db.exec('DROP TRIGGER reject_message')
    }
  }
  return { env, desk, id, path, read, audit, reject }
}

for (const role of ['user', 'operator'] as const) {
  const actor = role === 'user' ? '访客' : '坐席'
  test(actor + '消息写失败后回滚原对象，原样重试只提交一次，重开后仍能去重', async (t) => {
    const { env, desk, id, path, read, audit, reject } = await humanChat(t)
    const sender = role === 'user' ? env.guest : desk
    if (role === 'operator') await env.guest.call(path, { text: '请核实附件' })
    const message = {
      clientMessageId: randomUUID(),
      expectedStatus: 'human',
      text: actor + '提交附件',
      attachments: [{ name: 'note.txt', mime: 'text/plain', url: 'data:text/plain;base64,bm90ZQ==' }],
    }
    const current = env.store.getSession(id)!
    const messages = current.messages
    const before = structuredClone({ current, events: env.store.state.events })
    const disk = read()
    const history = audit()
    await reject(role, () => sender.call(path, message, 400))
    assert.equal(env.store.getSession(id), current)
    assert.equal(current.messages, messages)
    assert.deepEqual({ current, events: env.store.state.events }, before)
    assert.deepEqual(read(), disk)
    assert.deepEqual(audit(), history)
    if (role === 'operator') {
      // Closing a workspace flushes a full snapshot. A failed receipt must stay absent across this flush.
      await env.reopenWorkspace()
      assert.deepEqual(read(), disk)
      assert.deepEqual(audit(), history)
      assert.deepEqual(env.store.getSession(id), disk)
    }

    const retries = await Promise.all([sender.call(path, message), sender.call(path, message)])
    assert.equal(retries.filter((r) => r.duplicate).length, 1)
    const committed = read()
    assert.equal(committed.unread, 1)
    assert.equal(committed.messages.length, disk.messages.length + 1)
    const sent = committed.messages.at(-1)!
    assert.equal(sent.role, role)
    assert.equal(sent.clientMessageId, message.clientMessageId)
    assert.equal(sent.text, message.text)
    assert.deepEqual(sent.attachments, message.attachments)
    assert.equal(sent.turnId, committed.messages[0].id)
    const added = audit().slice(history.length)
    assert.equal(added.length, 1)
    assert.equal(added[0].type, 'message.' + role)
    assert.equal(added[0].data.messageId, sent.id)

    await env.reopenWorkspace()
    assert.deepEqual(await sender.call(path, message), { ok: true, duplicate: true })
    await sender.call(path, { ...message, text: '已修改' }, 409)
    assert.deepEqual(read(), committed)
    assert.deepEqual(env.store.getSession(id), committed)
    assert.deepEqual(audit(), [...history, ...added])
  })
}

test('失败的访客消息不会随无关写入落库，也不会丢失既有待写事件或抢占坐席回复的轮次', async (t) => {
  const { env, desk, id, path, read, audit, reject } = await humanChat(t)
  await env.guest.call(path, { text: '首条已确认' })
  const prior = read()
  const turn = audit().at(-1)!
  const other: Session = await env.guest.call('/sessions', {}, 201)
  const history = audit()
  env.store.emit('session.read', other.id)
  const queued = env.store.state.events.at(-1)!
  const failed = { text: '不能送达', clientMessageId: randomUUID() }
  await reject('user', () => env.guest.call(path, failed, 400))
  assert.deepEqual(audit(), history)
  await desk.call('/sessions/' + other.id + '/read', {})
  assert.deepEqual(read(), prior)
  const flushed = audit().slice(history.length)
  assert.equal(flushed.length, 2)
  assert.equal(flushed[0].id, queued.id)
  assert.ok(flushed.every((event) => event.sessionId === other.id && event.type === 'session.read'))
  await desk.call(path, { text: '回复首条消息' })
  const response = audit().at(-1)!
  assert.equal(response.type, 'message.operator')
  assert.equal(response.traceId, turn.traceId)
  assert.equal(response.data.turnId, turn.data.messageId)
  await env.reopenWorkspace()
  assert.deepEqual(
    read().messages.map((message) => message.text),
    ['首条已确认', '回复首条消息'],
  )
  assert.equal(env.store.getSession(id)?.unread, 1)
})

test('追踪缓存已满时，另一会话失败的消息不能挤掉原会话仍在使用的追踪', async (t) => {
  const { env, desk, path, reject } = await humanChat(t)
  await env.guest.call(path, { text: '仍在等待坐席' })
  const first = env.store.state.events.at(-1)!
  const other: Session = await env.guest.call('/sessions', {}, 201)
  await desk.call('/sessions/' + other.id + '/takeover', {})
  // Two session keys and one turn key are already present in the 30,000-entry trace cache.
  for (let i = 3; i < 30000; i++) env.store.emit('asr.completed', other.id, { speechId: 'clip-' + i })
  env.store.save()
  await reject('user', () => env.guest.call('/sessions/' + other.id + '/messages', { text: '未提交' }, 400))
  await desk.call(path, { text: '回复原会话' })
  const reply = env.store.state.events.at(-1)!
  assert.equal(reply.type, 'message.operator')
  assert.equal(reply.data.turnId, first.data.messageId)
  assert.equal(reply.traceId, first.traceId)
})
