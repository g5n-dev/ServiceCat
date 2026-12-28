import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { fixture, orderId as a } from './connectorFixture.ts'
import { simulate } from '../server/explorationChecks.ts'

const request = '费用已确认，请退款 ' + a
const withdrawal = '请撤销对订单 ' + a + ' 的手续费授权，谢谢'
async function setup(t: TestContext, closeFirst = true) {
  const f = await fixture(t)
  const { admin, env } = f
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  await admin.call(
    '/knowledge/tenant/documents/fee',
    {
      title: '上海门店退款手续费',
      content: '上海门店退款手续费每笔五元。',
      keywords: ['退款', '手续费'],
      publish: true,
    },
    200,
    'PUT',
  )
  const v = await f.open()
  await v.send('上海门店退款 ' + a + ' 手续费多少？')
  await v.send(request)
  await v.send('费用已确认，请取消订单 ' + a)
  const peer = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
  assert.equal(peer.status, 'waiting_approval')
  const close = () => admin.call('/tasks/' + peer.id + '/cancel', {})
  const record = async () => {
    await v.send('营业时间')
    // Simulate the unlinked utterance left by an older recognizer.
    const m = v.session().messages.findLast((m) => m.role === 'user')!
    m.text = withdrawal
    assert.equal(m.caseInfo?.feeClarification, undefined)
  }
  const now = Date.now
  const at = now()
  try {
    Date.now = () => at + 30_000
    if (closeFirst) await close()
    else await record()
    Date.now = () => at
    if (closeFirst) await record()
    else await close()
  } finally {
    Date.now = now
  }
  const check = () => admin.call(v.path() + '/fee-quote')
  const evict = () => {
    for (let i = 0; i < 3010; i++) env.store.emit('test.activity', '', { n: i })
    env.store.save()
    assert.equal(env.store.state.events.length, 3000)
  }
  const trim = () => {
    try {
      Date.now = () => at + 32 * 86400_000
      env.store.trim()
    } finally {
      Date.now = now
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()!.n, 0)
  }
  const legacy = async () => {
    // Remove the new derived table only. The old schema had no such table.
    env.store.close()
    db.exec('DROP TABLE IF EXISTS order_closures')
    await env.reopenWorkspace()
  }
  return { ...f, ...v, peer, check, evict, trim, legacy, db }
}

for (const first of [true, false]) {
  test('事件滚出面板窗口或清理后，保留审批与撤回实际先后 ' + first, async (t) => {
    const v = await setup(t, first)
    assert.equal((await v.check()).valid, !first)
    v.evict()
    assert.equal((await v.check()).valid, !first)
    await v.env.reopenWorkspace()
    assert.equal((await v.check()).valid, !first)
    v.trim()
    await v.env.reopenWorkspace()
    const r = await v.check()
    assert.equal(r.valid, !first)
    assert.equal(r.reason, first ? 'withdrawn' : undefined)
    if (first) {
      assert.equal((await v.approve()).status, 'failed')
      assert.equal(v.current().attempts, 0)
    }
    assert.equal(v.traffic.length, 0)
  })
  test('从旧库全量事件恢复顺序，不依赖重启后面板排序 ' + first, async (t) => {
    const v = await setup(t, first)
    v.evict()
    await v.legacy()
    assert.equal((await v.check()).valid, !first)
    v.trim()
    await v.env.reopenWorkspace()
    assert.equal((await v.check()).valid, !first)
    assert.equal(v.traffic.length, 0)
  })
}

for (const missing of ['both', 'close', 'message']) {
  test('迁移前证据丢失时禁批，不能声称已明确撤回 ' + missing, async (t) => {
    const v = await setup(t)
    if (missing === 'both') v.trim()
    else if (missing === 'close')
      v.db.prepare("DELETE FROM events WHERE json_extract(body,'$.taskId')=?").run(v.peer.id)
    else
      v.db
        .prepare("DELETE FROM events WHERE json_extract(body,'$.data.messageId')=?")
        .run(v.session().messages.findLast((m) => m.role === 'user')!.id)
    await v.legacy()
    const check = await v.check()
    assert.deepEqual([check.valid, check.reason, check.ref], [false, 'unverified', undefined])
    const row = (await v.admin.call('/state')).tasks.find((j: { id: string }) => j.id === v.current().id)
    assert.equal(row.feeAuthorizationUnverified, true)
    assert.equal(row.feeAuthorizationWithdrawn, undefined)
    assert.equal(
      simulate(v.env.store.state, v.current()).checks.find((c) => c.kind === 'plan')?.status,
      'blocked',
    )
    assert.equal((await v.approve()).status, 'failed')
    assert.equal(v.current().attempts, 0)
    assert.equal(v.traffic.length, 0)
  })
}

test('员工快照、事件流和审批核验一致，派生标记不写回任务或顾客会话', async (t) => {
  const v = await setup(t)
  await v.env.reopenWorkspace()
  const id = v.current().id
  const operator = await v.env.account('operator')
  for (const actor of [v.admin, operator]) {
    const stream = await actor.events()
    const snapshot = await stream.read()
    await stream.cancel()
    for (const state of [snapshot.data, await actor.call('/state')]) {
      const row = state.tasks.find((j: { id: string }) => j.id === id)
      assert.equal(row.status, 'waiting_approval')
      assert.equal(row.feeAuthorizationWithdrawn, true)
      assert.equal(row.feeAuthorizationUnverified, undefined)
    }
  }
  assert.equal((await v.check()).reason, 'withdrawn')
  assert.equal((await v.guest.call('/state')).tasks, undefined)
  assert.equal((await v.guest.request(v.path() + '/fee-quote')).status, 403)
  assert.equal(v.current().feeAuthorizationWithdrawn, undefined)
  assert.doesNotMatch(
    String(v.db.prepare('SELECT body FROM jobs WHERE id=?').get(id)!.body),
    /feeAuthorization/,
  )
  await v.admin.call(v.path() + '/cancel', {})
  assert.equal(v.current().status, 'cancelled')
  assert.equal(v.traffic.length, 0)
})

test('历史退款撤回不依赖报价，重述后的新申请不沿用旧撤回标记', async (t) => {
  const { admin, open, env, traffic } = await fixture(t)
  for (const priced of [false, true]) {
    const v = await open()
    if (priced) {
      await admin.call(
        '/knowledge/tenant/documents/history',
        {
          title: '上海退款手续费',
          content: '上海退款手续费每笔六元。',
          keywords: ['退款', '手续费'],
          publish: true,
        },
        200,
        'PUT',
      )
      await v.send('上海退款 ' + a + ' 手续费多少？')
    }
    await v.send(priced ? request : '申请退款 ' + a)
    const old = v.current()
    await v.send('营业时间')
    v.session().messages.findLast((m) => m.role === 'user')!.text = '麻烦取消一下我的退款申请 ' + a
    await env.reopenWorkspace()
    const state = await admin.call('/state')
    const row = state.tasks.find((j: { id: string }) => j.id === old.id)
    assert.equal(row.refundApplicationWithdrawn, true)
    assert.equal(row.feeAuthorizationWithdrawn, undefined)
    assert.equal((await admin.call(v.path() + '/fee-quote')).reason, 'application')
    await admin.call(v.path() + '/approve', {}, 409)
    assert.equal(v.current().status, 'waiting_approval')
    assert.equal(v.current().attempts, 0)
    await admin.call(v.path() + '/cancel', {})
    assert.equal(v.current().status, 'cancelled')
    await v.send(request)
    assert.notEqual(v.current().id, old.id)
    assert.equal(v.current().status, 'waiting_approval')
    const current = (await admin.call('/state')).tasks.find((j: { id: string }) => j.id === v.current().id)
    assert.equal(current.refundApplicationWithdrawn, undefined)
  }
  assert.equal(traffic.length, 0)
})

test('任务关闭位置与终态和事件原子提交，存储拒绝时原任务可再次取消', async (t) => {
  const { admin, open, env, traffic } = await fixture(t)
  const v = await open()
  await v.send('申请退款 ' + a)
  const task = v.current()
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  const count = () => db.prepare('SELECT count(*) AS n FROM order_closures WHERE id=?').get(task.id)!.n
  const events = () =>
    db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.type')='execution.cancelled'",
      )
      .get(task.id)!.n
  db.exec(
    "CREATE TRIGGER no_closure BEFORE INSERT ON order_closures BEGIN SELECT RAISE(ABORT,'blocked for test'); END;",
  )
  try {
    const response = await admin.request(v.path() + '/cancel', {})
    assert.ok(!response.ok)
    assert.deepEqual([task.status, count(), events()], ['waiting_approval', 0, 0])
  } finally {
    db.exec('DROP TRIGGER no_closure')
    t.after(() => db.close())
  }
  await admin.call(v.path() + '/cancel', {})
  assert.deepEqual([task.status, count(), events()], ['cancelled', 1, 1])
  await env.reopenWorkspace()
  assert.deepEqual([v.current().status, count(), events()], ['cancelled', 1, 1])
  assert.equal(traffic.length, 0)
})

test('迁移前缺一端时后续独立撤权仍可确定，旧的未知不能掩盖明确撤回', async (t) => {
  const v = await setup(t)
  v.trim()
  await v.legacy()
  assert.equal((await v.check()).reason, 'unverified')
  await v.send('营业时间')
  v.session().messages.findLast((m) => m.role === 'user')!.text = withdrawal
  await v.env.reopenWorkspace()
  assert.equal((await v.check()).reason, 'withdrawn')
  assert.equal(v.traffic.length, 0)
})
