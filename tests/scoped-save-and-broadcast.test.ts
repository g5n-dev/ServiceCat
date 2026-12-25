import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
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
