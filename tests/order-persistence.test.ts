import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('查单和沙盒撤单只写业务记录，正式撤单在提交成功时才持久化订单簿', async (t) => {
  const env = await environment(t)
  const { guest, admin, store } = env
  // Include the lazily created sample orders in the starting snapshot.
  store.save(true)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TABLE writes(seq INTEGER PRIMARY KEY);
    CREATE TRIGGER count_insert AFTER INSERT ON workspace BEGIN INSERT INTO writes VALUES(NULL); END;
    CREATE TRIGGER count_update AFTER UPDATE ON workspace BEGIN INSERT INTO writes VALUES(NULL); END;`)
  const count = () => db.prepare('SELECT count(*) AS n FROM writes').get()?.n
  const orders = () =>
    (JSON.parse(String(db.prepare('SELECT body FROM workspace WHERE id=1').get()!.body)) as State).orders
  const before = orders()
  assert.equal(before?.find((x) => x.id === 'SC20260518')?.status, '未发货')
  const live = await guest.call('/sessions', {}, 201)
  const preview = await admin.call(
    '/sessions',
    { agentId: 'mia', simulation: { delayMs: 0, fail: false, sandbox: { tools: {} } } },
    201,
  )
  for (const id of ['SC20260518', 'SC20260519', 'SC20260518']) {
    await guest.call('/sessions/' + live.id + '/messages', { text: '查询订单 ' + id })
    assert.equal(store.state.tasks[0].status, 'completed')
  }
  assert.equal(count(), 0)
  async function approve(id: string) {
    await admin.call('/tasks/' + id + '/approve', {})
    await tick()
  }
  const cancel = { text: '取消订单 SC20260518' }
  await admin.call('/sessions/' + preview.id + '/messages', cancel)
  await approve(store.state.tasks[0].id)
  assert.equal(
    store.getSession(preview.id)?.sandboxOrders?.find((o) => o.id === 'SC20260518')?.status,
    '已取消',
  )
  assert.equal(count(), 0)
  assert.deepEqual(orders(), before)
  await guest.call('/sessions/' + live.id + '/messages', cancel)
  const job = store.state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  db.exec(`CREATE TRIGGER reject BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.completed'
    BEGIN SELECT RAISE(ABORT,'rejected'); END;`)
  await approve(job.id)
  db.exec('DROP TRIGGER reject')
  assert.equal(job.status, 'failed')
  assert.equal(count(), 0)
  assert.deepEqual(orders(), before)
  assert.deepEqual(store.state.orders, before)
  await admin.call('/tasks/' + job.id + '/retry', {})
  await approve(job.id)
  assert.equal(job.status, 'completed')
  assert.equal(count(), 1)
  assert.equal(orders()?.find((x) => x.id === 'SC20260518')?.status, '已取消')
  assert.deepEqual(orders(), store.state.orders)
  await guest.call('/sessions/' + live.id + '/messages', { text: '查询订单 SC20260518' })
  assert.equal(count(), 1)
  await env.reopenWorkspace()
  assert.deepEqual(env.store.state.orders, orders())
})
