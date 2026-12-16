import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { Session } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-control-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const state = store.state
  const s: Session = {
    id: 'session',
    name: '测试',
    status: 'active',
    channel: 'chat',
    agentId: 'mia',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    intents: [],
  }
  state.sessions.push(s)
  const runtime = createRuntime({
    ...store,
    decrypt: () => '',
    generate: async () => assert.fail('仅本机规则'),
  })
  t.after(() => {
    db.exec('DROP TRIGGER IF EXISTS stop_control')
    db.close()
    runtime.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await runtime.send(s.id, '取消订单 SC20260518')
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  const read = () => JSON.parse(String(db.prepare('SELECT body FROM jobs WHERE id=?').get(job.id)!.body))
  function reject(type: 'execution.approved' | 'task.control' | 'execution.cancelled') {
    db.exec(`CREATE TRIGGER stop_control BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='${type}'
      BEGIN SELECT RAISE(ABORT,'test_control_rejected'); END`)
    return () => db.exec('DROP TRIGGER stop_control')
  }
  const persistedEvents = () =>
    db
      .prepare('SELECT id FROM events ORDER BY rowid')
      .all()
      .map((x) => x.id)
  return { state, store, runtime, s, job, read, reject, persistedEvents }
}

test('审批事务中止时原任务与意图原地恢复，失败事件不能在后续写入时重现，重试只执行一次', async (t) => {
  const { state, store, runtime, s, job, read, reject, persistedEvents } = await fixture(t)
  const intent = s.intents[0],
    before = structuredClone({ s, job, events: state.events })
  const previous = read()
  const allow = reject('execution.approved')
  assert.throws(() => runtime.task(job.id, 'approve', 'admin'), /test_control_rejected/)
  allow()
  await tick()
  assert.equal(s.intents[0], intent)
  assert.equal(state.tasks[0], job)
  assert.equal(job.status, 'waiting_approval')
  assert.deepEqual({ s, job, events: state.events }, before)
  assert.deepEqual(read(), previous)
  store.emit('session.read', s.id)
  store.save()
  assert.deepEqual(persistedEvents(), [...before.events.map((e) => e.id), state.events.at(-1)!.id])
  assert.deepEqual(read(), previous)
  assert.equal(state.orders![0].status, '未发货')
  runtime.task(job.id, 'approve', 'admin')
  await tick()
  assert.equal(read().status, 'completed')
  assert.equal(state.orders![0].status, '已取消')
  for (const type of ['execution.approved', 'task.control', 'execution.dispatched', 'execution.completed']) {
    assert.equal(state.events.filter((e) => e.type === type).length, 1, type)
  }
  assert.equal(s.messages.filter((m) => m.role === 'system').length, 1)
})

test('记录操作人失败不得派发任务，撤销事务失败不得保留客户回执，可再次操作', async (t) => {
  const { state, runtime, s, job, read, reject } = await fixture(t)
  const before = structuredClone({ s, job, events: state.events })
  for (const [action, type] of [
    ['approve', 'task.control'],
    ['cancel', 'task.control'],
    ['cancel', 'execution.cancelled'],
  ] as const) {
    const allow = reject(type)
    assert.throws(() => runtime.task(job.id, action, 'admin'), /test_control_rejected/)
    allow()
    await tick()
    assert.deepEqual({ s, job, events: state.events }, before)
    assert.equal(read().status, 'waiting_approval')
    assert.equal(state.orders![0].status, '未发货')
  }
  runtime.task(job.id, 'cancel', 'admin')
  assert.equal(read().status, 'cancelled')
  assert.equal(s.messages.filter((m) => m.role === 'system').length, 1)
  assert.deepEqual(
    state.events.filter((e) => e.type === 'task.control').map((e) => e.data),
    [{ action: 'cancel', operator: 'admin' }],
  )
})
