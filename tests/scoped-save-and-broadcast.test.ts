import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
import { environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']

async function subscribe(t: TestContext, ...clients: Client[]) {
  const streams = await Promise.all(clients.map((client) => client.events()))
  t.after(async () => {
    await Promise.allSettled(streams.map((stream) => stream.cancel()))
  })
  for (const stream of streams) assert.equal((await stream.read()).type, 'snapshot')
  return streams
}

test('无事件会话和回复只写目标行，员工与所属访客都收到增量', async (t) => {
  const { admin, guest, store, dir } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions', {}, 201)
  const streams = await subscribe(t, admin, guest)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TABLE touched (id TEXT);
    CREATE TRIGGER track_session AFTER UPDATE ON sessions BEGIN INSERT INTO touched VALUES(NEW.id); END;
    CREATE TRIGGER track_config AFTER INSERT ON workspace BEGIN INSERT INTO touched VALUES('config'); END;`)
  const session = store.getSession(id)!
  for (const unread of [2, 3]) {
    if (unread === 2)
      store.commitSession(session, () => {
        session.unread = unread
      })
    else {
      session.unread = unread
      store.saveReply(session, 'turn', () => assert.fail('unexpected reply failure'))
    }
    for (const stream of streams) {
      const { type, data } = await stream.read()
      assert.equal(type, 'patch')
      assert.deepEqual(
        data.sessions.map((s: Session) => [s.id, s.unread]),
        [[id, unread]],
      )
      assert.equal(data.settings, undefined)
      assert.deepEqual(data.events ?? [], [])
    }
    assert.equal(
      db.prepare("SELECT json_extract(body,'$.unread') n FROM sessions WHERE id=?").get(id)?.n,
      unread,
    )
  }
  assert.deepEqual(
    db
      .prepare('SELECT id FROM touched')
      .all()
      .map((r) => r.id),
    [id, id],
  )
})

test('无事件配置和同批策略变化都能送达，下一批仍按角色裁剪', async (t) => {
  const { admin, account, guest, store } = await environment(t)
  const operator = await account('operator')
  const [staff, ops, customer] = await subscribe(t, admin, operator, guest)
  const changeBudget = (budget: number) =>
    store.commitConfig(() => {
      store.state.settings = { ...store.state.settings, budget }
    })
  const changePolicy = (allowInterrupt: boolean) =>
    store.commitConfig(() => {
      store.state.policy = { ...store.state.policy, allowInterrupt }
      store.emit('config.policy.saved')
    })

  changeBudget(400)
  assert.equal((await staff.read()).data.settings.budget, 400)
  assert.equal((await ops.read()).data.settings.budget, 0)
  changeBudget(456)
  changePolicy(false)
  const mixed = await staff.read()
  assert.equal(mixed.type, 'patch')
  assert.equal(mixed.data.settings.budget, 456)
  assert.equal(mixed.data.policy.allowInterrupt, false)
  assert.equal((await ops.read()).data.settings.budget, 0)
  assert.equal((await customer.read()).data.voice.mode, 'off')

  changePolicy(true)
  const narrow = await staff.read()
  assert.equal(narrow.data.settings, undefined)
  assert.equal(narrow.data.policy.allowInterrupt, true)
  assert.equal((await customer.read()).data.voice.mode, 'semantic')
})

test('同角色同批只序列化一次，跨角色、跨访客的增量和流式片段保持隔离', async (t) => {
  const { admin, guest, browser, store, account } = await environment(t)
  const agent = await account('agent')
  const other = browser(true)
  await other.call('/auth/guest', {})
  const first = await guest.call('/sessions', {}, 201)
  const second = await other.call('/sessions', {}, 201)
  const streams = await subscribe(t, admin, admin, agent, guest, other)
  assert.equal(store.listeners.size, 1)
  let serializations = 0
  const clips = [first, second].map(({ id }, index) => {
    const session = store.getSession(id)!
    const message = {
      id: 'm-' + index,
      role: 'assistant' as const,
      createdAt: Date.now(),
      text: '',
      streaming: true,
    }
    store.commitSession(session, () => {
      session.messages.push(message)
      store.emit('model.started', id)
    })
    // Count only wire serialization. The desk and customer projections copy
    // allowlisted fields and must never serialize this raw object.
    Object.defineProperty(message, 'toJSON', {
      configurable: true,
      value() {
        serializations++
        return { ...message }
      },
    })
    t.after(() => {
      Reflect.deleteProperty(message, 'toJSON')
    })
    const text = '回复 ' + index
    store.stream(id, message.id, text)
    return { sessionId: id, messageId: message.id, text }
  })
  const [a, b, desk, one, two] = await Promise.all(streams.map((stream) => stream.read()))
  assert.equal(a.type, 'patch')
  assert.deepEqual(a, b)
  assert.equal(serializations, 2)
  assert.equal(a.data.events.length, 2)
  assert.equal(desk.data.sessions.length, 2)
  assert.equal(desk.data.events, undefined)
  assert.equal(desk.data.sessions[0].intents, undefined)
  assert.deepEqual(
    one.data.sessions.map((s: Session) => s.id),
    [first.id],
  )
  assert.deepEqual(
    two.data.sessions.map((s: Session) => s.id),
    [second.id],
  )
  for (const [index, stream] of streams.entries()) {
    const result = await stream.read()
    assert.equal(result.type, 'tokens')
    assert.deepEqual(result.data, index < 3 ? clips : [clips[index - 3]])
  }
})

test('无事件任务持久化到对应行，SQLite 忽略写入时连同会话回滚', async (t) => {
  const { admin, guest, store, dir } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
  const job = store.state.tasks[0]
  const session = store.getSession(id)!
  const before = job.updatedAt
  const original = session.name
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  t.after(() => db.close())
  const persisted = () =>
    db.prepare("SELECT json_extract(body,'$.updatedAt') n FROM jobs WHERE id=?").get(job.id)?.n
  const edit = (updatedAt: number) =>
    store.commitTask(job, undefined, () => {
      session.name = '变更 ' + updatedAt
      job.updatedAt = updatedAt
    })
  const [live] = await subscribe(t, admin)
  for (const table of ['sessions', 'jobs']) {
    db.exec('CREATE TRIGGER skip_write BEFORE UPDATE ON ' + table + ' BEGIN SELECT RAISE(IGNORE); END')
    try {
      assert.throws(() => edit(before + 1), /未保存/)
    } finally {
      db.exec('DROP TRIGGER skip_write')
    }
    assert.equal(job.updatedAt, before)
    assert.equal(session.name, original)
    assert.equal(persisted(), before)
    assert.equal(
      db.prepare("SELECT json_extract(body,'$.name') n FROM sessions WHERE id=?").get(id)?.n,
      original,
    )
  }
  edit(before + 2)
  const patch = await live.read()
  assert.equal(patch.type, 'patch')
  assert.equal(patch.data.tasks[0].updatedAt, before + 2)
  assert.equal(patch.data.sessions[0].name, session.name)
  assert.deepEqual(patch.data.events, [])
  assert.equal(persisted(), before + 2)
})
