import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('内置撤单完成事务失败时回滚订单和成功回执，任务明确失败且重开后不重放', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  // The demo order book is initialized lazily by the scheduler after the seed write.
  env.store.save(true)
  const { id }: Session = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
  const before: State = await admin.call('/state')
  const task = before.tasks[0]
  assert.equal(task.status, 'waiting_approval')
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER fail_completion BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='execution.completed'
    BEGIN SELECT RAISE(ABORT,'test_terminal_write_failed'); END`)
  try {
    await admin.call('/tasks/' + task.id + '/approve', {})
    await tick()
  } finally {
    db.exec('DROP TRIGGER fail_completion')
  }
  async function verify() {
    const state: State = await admin.call('/state')
    assert.equal(state.tasks.length, 1)
    const job = state.tasks[0]
    assert.equal(job.id, task.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.attempts, 1)
    assert.match(job.error ?? '', /保存|存储|持久|写入|提交|数据库/)
    assert.equal(job.result, undefined)
    assert.deepEqual(state.orders, before.orders)
    assert.equal(state.sessions[0].intents[0].status, 'failed')
    const messages = ((await guest.call('/state')).sessions[0] as Session).messages
    const replies = messages.filter((m) => m.role === 'system')
    assert.equal(replies.length, 1)
    assert.match(replies[0].text, /失败|未完成|未成功|未执行|未生效/)
    assert.doesNotMatch(replies[0].text, /已取消|test_terminal_write_failed/)
    const events = state.events.filter((e) => e.taskId === task.id)
    for (const type of ['execution.approved', 'task.control', 'execution.failed'])
      assert.equal(events.filter((e) => e.type === type).length, 1, type)
    assert.equal(events.filter((e) => e.type === 'execution.completed').length, 0)
    const saved = (table: 'jobs' | 'sessions' | 'workspace', key: string | number) =>
      JSON.parse(String(db.prepare('SELECT body FROM ' + table + ' WHERE id=?').get(key)!.body))
    assert.deepEqual(saved('workspace', 1).orders, before.orders)
    assert.deepEqual(saved('jobs', task.id), job)
    assert.deepEqual(saved('sessions', id).messages, state.sessions[0].messages)
    assert.equal(
      db
        .prepare("SELECT count(*) AS n FROM events WHERE json_extract(body,'$.type')='execution.completed'")
        .get()?.n,
      0,
    )
  }
  await verify()
  await admin.call('/sessions/' + id + '/read', {})
  await verify()
  await env.reopenWorkspace()
  await verify()
})

test('入队拒写后没有孤立任务或成功事件，重启不再派发，客户可重新提问', async (t) => {
  const env = await environment(t)
  const { id }: Session = await env.guest.call('/sessions', {}, 201)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const path = '/sessions/' + id + '/messages'
  const data = { text: '查订单 SC20260519', clientMessageId: 'c019ffff-ad48-45f8-b57d-395f14e899b8' }
  db.exec(`CREATE TRIGGER fail_queue BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.queued'
     BEGIN SELECT RAISE(ABORT,'test_queue_failed'); END`)
  try {
    await env.guest.call(path, data)
  } finally {
    db.exec('DROP TRIGGER fail_queue')
  }
  for (const reopen of [false, true]) {
    if (reopen) await env.reopenWorkspace()
    assert.equal(env.store.state.tasks.length, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM jobs').get()?.n, 0)
    assert.equal(env.store.state.events.filter((e) => e.type.startsWith('execution.')).length, 0)
    assert.equal(env.store.state.events.filter((e) => e.type === 'planning.failed').length, 1)
    assert.match(env.store.getSession(id)!.messages.at(-1)!.text, /未执行/)
    assert.deepEqual(await env.guest.call(path, data), { ok: true, duplicate: true })
  }
  await env.guest.call(path, { text: data.text })
  assert.deepEqual(
    env.store.state.tasks.map((j) => [j.status, j.attempts]),
    [['completed', 1]],
  )
})
