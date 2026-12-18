import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session } from '../shared.ts'
import { environment } from './httpFixture.ts'

const ignored = { ok: true, ignored: true }

test('已收终稿的临时稿与撤回不能覆盖新草稿，重启后仍按会话和发送人识别回执', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  const { id }: Session = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const live = () => env.store.getSession(id)!
  const a = randomUUID()
  await guest.call(path + '/messages', { text: '查询订单 SC20260519', clientMessageId: a })
  for (const reopen of [false, true]) {
    if (reopen) await env.reopenWorkspace()
    await guest.call(path + '/partial', { text: '查物流 SC20260518', speechId: randomUUID(), turnId: null })
    const snapshot = structuredClone(live())
    assert.equal(snapshot.intents.at(-1)?.status, 'provisional')
    for (const text of ['取消订单 SC20260519', '']) {
      assert.deepEqual(await guest.call(path + '/partial', { text, speechId: a, turnId: null }), ignored)
      assert.deepEqual(live(), snapshot)
    }
  }
  const text = '查询订单'
  const other = await guest.call('/sessions', { channel: 'voice' }, 201)
  assert.deepEqual(await guest.call('/sessions/' + other.id + '/partial', { text, speechId: a }), {
    ok: true,
  })
  assert.equal((await admin.call(path + '/partial', { text, speechId: a })).intent.status, 'provisional')
})

test('先打断 A 仍可收到指向 A 的 B 临时稿，B 正式输入后拒绝指向 A 的晚到请求', async (t) => {
  const { admin, store } = await environment(t)
  const { id }: Session = await admin.call(
    '/sessions',
    {
      agentId: 'mia',
      channel: 'voice',
      simulation: { delayMs: 2000, fail: false },
    },
    201,
  )
  const path = '/sessions/' + id
  const live = store.getSession(id)!
  const clientMessageId = randomUUID()
  const sending = admin.call(path + '/messages', { text: '查询订单 SC20260519', clientMessageId })
  for (let i = 0; i < 200 && !live.pendingReply; i++) await delay(5)
  const turnId = live.pendingReply?.turnId
  assert.ok(turnId)
  assert.deepEqual(
    await admin.call(path + '/partial', { text: '取消订单', speechId: clientMessageId, turnId }),
    ignored,
  )
  // An acknowledgement does not replace the answer B is interrupting.
  await admin.call(path + '/messages', { text: '嗯嗯', clientMessageId: randomUUID() })
  assert.equal(live.pendingReply?.turnId, turnId)
  await admin.call(path + '/interrupt', { turnId })
  await sending
  assert.equal(live.pendingReply, undefined)
  const speechId = randomUUID()
  const text = '查物流 SC20260518'
  const { intent } = await admin.call(path + '/partial', { text, speechId, turnId })
  assert.equal(intent.status, 'provisional')
  live.simulation!.delayMs = 0
  await admin.call(path + '/messages', { text, clientMessageId: speechId })
  assert.equal(
    live.intents.find((i) => i.id === intent.id)?.messageId,
    live.messages.findLast((m) => m.role === 'user')?.id,
  )
  await admin.call(path + '/partial', { text: '查询订单', turnId: null })
  const snapshot = structuredClone(live)
  assert.equal(snapshot.intents.at(-1)?.status, 'provisional')
  for (const target of [{ turnId }, { clientMessageId }]) {
    for (const text of ['取消订单', '']) {
      assert.deepEqual(await admin.call(path + '/partial', { text, ...target }), ignored)
      assert.deepEqual(live, snapshot)
    }
  }
})
