import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planEvaluation } from '../server/evaluationContext.ts'
import { environment } from './httpFixture.ts'

const order = 'SC20260518'

async function request(env: Awaited<ReturnType<typeof environment>>, type = 'order.cancel') {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id && j.capabilityId === type)
  await send((type === 'order.cancel' ? '取消订单 ' : '申请退款 ') + order)
  const origin = user().id
  const original = jobs()[0].id
  assert.equal(jobs()[0].status, 'waiting_approval')
  const decide = (action: 'approve' | 'cancel') => env.admin.call('/tasks/' + original + '/' + action, {})

  function assertNoResubmission(status: 'waiting_approval' | 'completed' | 'cancelled') {
    assert.deepEqual(
      jobs().map((j) => [j.id, j.input.orderId, j.status, j.attempts]),
      [[original, order, status, status === 'completed' ? 1 : 0]],
    )
    if (status === 'waiting_approval') assert.equal(user().caseInfo?.continuedFrom, origin)
    // Evaluation replays the customer's turns without administrator decisions.
    // It must still recognize a continuation and emit no duplicate tool call.
    const plans = planEvaluation(env.store.state, {
      id: 'continuation-guard',
      agentId: session().agentId,
      text: user().text,
      expected: type,
      origin: { kind: 'turn', sessionId: id, messageId: user().id },
    })
    assert.ok(plans.length)
    assert.deepEqual(
      plans.flatMap((p) => p.calls),
      [],
    )
  }
  return { send, decide, session, jobs, original, assertNoResubmission }
}

test('审批已经结束，续办只能引用已完成的结果或提示撤销，不能重新送审', async (t) => {
  for (const action of ['approve', 'cancel'] as const) {
    await t.test(action, async (t) => {
      const env = await environment(t)
      const { send, decide, session, assertNoResubmission } = await request(env, 'order.refund')
      await decide(action)
      await env.reopenWorkspace()
      if (action === 'approve') await send('查物流 SC20260519')
      const before = structuredClone(env.store.state.orders)
      await send('继续申请退款 SC20260518')
      assertNoResubmission(action === 'approve' ? 'completed' : 'cancelled')
      assert.deepEqual(env.store.state.orders, before)
      if (action === 'approve') assert.match(session().messages.at(-1)!.text, /已退款|已完成/)
    })
  }
})

test('续办追问后补号时复述动作，同一单号仍复用原审批', async (t) => {
  const env = await environment(t)
  for (const reply of ['取消订单 SC 20260518', '确认取消订单 SC 20260518']) {
    await t.test(reply, async () => {
      const { send, assertNoResubmission } = await request(env)
      await send('继续取消订单 SC')
      await env.reopenWorkspace()
      await send(reply)
      assertNoResubmission('waiting_approval')
    })
  }
})

test('附和词与继续请求出现在同一语音轮次，也不能重复送审', async (t) => {
  const env = await environment(t)
  for (const prefix of ['嗯，', '好的，', '那就']) {
    await t.test(prefix, async () => {
      const { send, assertNoResubmission } = await request(env)
      await send(prefix + '继续取消订单 SC 20260518')
      assertNoResubmission('waiting_approval')
    })
  }
})

test('另一单的待补号请求收到原单号，只复用原审批且不能重建已撤销审批', async (t) => {
  const env = await environment(t)
  for (const withdrawn of [false, true]) {
    await t.test(withdrawn ? '原单已撤销' : '原单待审批', async () => {
      const { send, session, assertNoResubmission } = await request(env)
      await send('另一单取消订单')
      assert.equal(session().intents.at(-1)?.status, 'missing')
      if (withdrawn) await send('不要取消订单 SC 20260518')
      await send(order)
      assertNoResubmission(withdrawn ? 'cancelled' : 'waiting_approval')
    })
  }
})

test('管理员撤销原单后，客户明确重新发起业务可以产生独立审批', async (t) => {
  const env = await environment(t)
  const { send, jobs, decide, original } = await request(env)
  await decide('cancel')
  await env.reopenWorkspace()
  await send('重新办理取消订单 SC20260518')
  assert.equal(jobs().length, 2)
  assert.equal(jobs().find((j) => j.id === original)?.status, 'cancelled')
  const next = jobs().find((j) => j.id !== original)!
  assert.equal(next.input.orderId, order)
  assert.equal(next.status, 'waiting_approval')
  assert.equal(next.attempts, 0)
})
