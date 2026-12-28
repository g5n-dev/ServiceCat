import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
import { environment } from './httpFixture.ts'
import type { Changes, openStore } from '../server/store.ts'

async function checkpoint(store: ReturnType<typeof openStore>) {
  const next = new Promise<Changes>((resolve) => {
    const once = (batch: Changes) => {
      store.listeners.delete(once)
      resolve(batch)
    }
    store.listeners.add(once)
  })
  store.save(true)
  assert.equal((await next).reset, true)
}

test('eventless session, reply and task commits persist and stream only the scoped rows', async (t) => {
  const { admin, store, dir } = await environment(t)
  const first = await admin.call('/sessions', { agentId: 'mia' }, 201)
  await admin.call('/sessions/' + first.id + '/messages', { text: '查订单 SC20260519' })
  await admin.call('/sessions', { agentId: 'mia' }, 201)
  await checkpoint(store)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TABLE writes(id TEXT);
    CREATE TRIGGER count_sessions AFTER UPDATE ON sessions BEGIN INSERT INTO writes VALUES(NEW.id); END;
    CREATE TRIGGER count_jobs AFTER UPDATE ON jobs BEGIN INSERT INTO writes VALUES(NEW.id); END;
    CREATE TRIGGER count_workspace AFTER INSERT ON workspace BEGIN INSERT INTO writes VALUES('workspace'); END;`)
  const live = await admin.events()
  try {
    assert.equal((await live.read()).type, 'snapshot')
    const session = store.getSession(first.id)!
    store.commitSession(session, () => {
      session.unread = 2
    })
    const sessionPatch = await live.read()
    assert.equal(sessionPatch.type, 'patch')
    assert.deepEqual(sessionPatch.data, {
      events: [],
      sessions: [JSON.parse(JSON.stringify(session))],
      tasks: [],
    })
    session.unread = 0
    store.saveReply(session, 'turn-1', () => {})
    assert.deepEqual((await live.read()).data, {
      events: [],
      sessions: [JSON.parse(JSON.stringify(session))],
      tasks: [],
    })
    const task = store.state.tasks[0]
    store.commitTask(task, undefined, () => {
      task.updatedAt++
    })
    const taskPatch = await live.read()
    assert.equal(taskPatch.type, 'patch')
    assert.equal(taskPatch.data.tasks[0].updatedAt, task.updatedAt)
    assert.deepEqual(
      db
        .prepare('SELECT id FROM writes ORDER BY rowid')
        .all()
        .map((r) => r.id),
      [first.id, first.id, first.id, task.id],
    )
    assert.equal(
      db.prepare("SELECT json_extract(body,'$.updatedAt') AS saved FROM jobs WHERE id=?").get(task.id)?.saved,
      task.updatedAt,
    )
    store.save()
    assert.equal((await live.read()).type, 'snapshot')
  } finally {
    await live.cancel()
  }
})

test('eventless config survives a mixed voice batch and remains role-projected', async (t) => {
  const { admin, account, store, dir } = await environment(t)
  const operator = await account('operator')
  await checkpoint(store)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const streams = await Promise.all([admin.events(), operator.events()])
  try {
    await Promise.all(streams.map((s) => s.read()))
    store.commitConfig(() => {
      store.state.settings = { ...store.state.settings, workspace: '新值', budget: 637 }
    })
    store.commitConfig(() => {
      store.state.interruption = { ...store.state.interruption, threshold: 0.048 }
      store.emit('config.interruption.saved')
    })
    const [a, b] = await Promise.all(streams.map((s) => s.read()))
    for (const frame of [a, b]) {
      assert.equal(frame.type, 'patch')
      assert.equal(frame.data.settings.workspace, '新值')
      assert.equal(frame.data.interruption.threshold, 0.048)
    }
    assert.equal(a.data.settings.budget, 637)
    assert.equal(b.data.settings.budget, 0)
    assert.equal(
      db.prepare("SELECT json_extract(body,'$.settings.budget') AS budget FROM workspace").get()?.budget,
      637,
    )
    store.commitConfig(() => store.emit('config.interruption.saved'))
    for (const stream of streams) assert.equal((await stream.read()).data.settings, undefined)
  } finally {
    await Promise.all(streams.map((s) => s.cancel()))
  }
})

test('same-role staff share one serialization per batch, customers receive only their own session and tokens', async (t) => {
  const { admin, guest, browser, store } = await environment(t)
  const other = browser(true)
  await other.call('/auth/guest', {})
  const first = await guest.call('/sessions', {}, 201)
  const second = await other.call('/sessions', {}, 201)
  await checkpoint(store)
  const streams = await Promise.all([admin.events(), admin.events(), guest.events(), other.events()])
  try {
    await Promise.all(streams.map((s) => s.read()))
    for (const { id } of [first, second]) {
      const session = store.getSession(id)!
      session.messages.push({
        id: 'm-' + id,
        role: 'assistant',
        text: '',
        createdAt: Date.now(),
        streaming: true,
      })
      store.emit('model.started', id, { modelId: 'local', model: 'mock' })
    }
    store.save()
    const stringify = t.mock.method(JSON, 'stringify')
    for (const { id } of [first, second]) store.stream(id, 'm-' + id, '流式回复 ' + id)
    const [a, b, one, two] = await Promise.all(streams.map((s) => s.read()))
    const [ta, tb, tone, ttwo] = await Promise.all(streams.map((s) => s.read()))
    stringify.mock.restore()
    const encoded = stringify.mock.calls.map((c) => c.arguments[0])
    assert.equal(
      encoded.filter((x) => Array.isArray(x) && x.length === 2 && x[0]?.messageId === 'm-' + first.id).length,
      1,
    )
    assert.equal(encoded.filter((x) => x?.sessions?.length === 2 && x?.events?.length === 2).length, 1)
    assert.equal(a.type, 'patch')
    assert.deepEqual(a, b)
    assert.equal(ta.type, 'tokens')
    assert.deepEqual(ta, tb)
    assert.equal(ta.data.length, 2)
    for (const [session, patch, delta] of [
      [first, one, tone],
      [second, two, ttwo],
    ]) {
      assert.equal(patch.type, 'patch')
      assert.equal(patch.data.events, undefined)
      assert.equal(patch.data.sessions.length, 1)
      assert.equal(patch.data.sessions[0].id, session.id)
      assert.deepEqual(delta.data, [
        { sessionId: session.id, messageId: 'm-' + session.id, text: '流式回复 ' + session.id },
      ])
    }
  } finally {
    await Promise.all(streams.map((s) => s.cancel()))
  }
})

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
