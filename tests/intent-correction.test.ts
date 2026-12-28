import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Evaluation } from '../routing.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

test('明确改查只产生查询，不能把新单号补给上一轮的退款或撤单', async (t) => {
  const { admin, guest, store } = await environment(t)
  const cases = [
    ['申请退款 SC20260519', '改查 SC20260518'],
    ['申请退款', '改查订单 SC20260518'],
    ['取消订单', '不对，我的意思是查订单 SC20260518'],
    ['申请退款 SC20260519', '不是这个，改查 SC20260518'],
    ['取消订单', '不要取消订单 SC20260519，查订单 SC20260518'],
    ['取消订单', '不退款，查订单 SC20260518'],
    ['申请退款', '不对改查 SC20260518'],
    ['查订单 SC20260519', '不是取消订单，是查订单 SC20260518'],
    ['申请退款', '不是要退款，而是查订单 SC20260518'],
  ]
  for (const [first, text] of cases) {
    await t.test(first + ' → ' + text, async () => {
      const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
      const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
      await send(first)
      await send(text)
      const session = store.getSession(id)!
      const anchor = session.messages.findLast((m) => m.role === 'user')!
      const intents = session.intents.filter((i) => i.messageId === anchor.id)
      const jobs = store.state.tasks.filter((j) => intents.some((i) => i.id === j.intentId))
      assert.deepEqual(
        jobs.map((j) => [j.capabilityId, j.input.orderId, j.status]),
        [['order.query', 'SC20260518', 'completed']],
      )
      const formal: Evaluation = {
        id: 'probe',
        agentId: session.agentId,
        text,
        expected: 'order.query',
        origin: { kind: 'turn', sessionId: id, messageId: anchor.id },
      }
      const sample = prepareEvaluations(store.state)(formal)
      assert.equal(sample.contextCount, 1)
      assert.deepEqual(
        sample.plan().flatMap((p) => p.calls.map((c) => c.id)),
        ['order.query'],
      )
      const { original } = await admin.call('/evaluations/branch', {
        sessionId: id,
        messageId: anchor.id,
        inputs: [text],
        sandbox: { tools: {} },
      })
      assert.deepEqual(
        original.intents.map((i: { type: string }) => i.type),
        ['order.query'],
      )
      assert.equal(
        store.state.tasks.filter((j) => j.sessionId === id && j.status === 'waiting_approval').length,
        0,
      )
    })
  }
})

test('仅更正号码仍沿用原待批动作，明确查单时保留条件 DSL 的只读路径', () => {
  const state = seed(false)
  const [prior] = planTurn(state, 'mia', '申请退款 SC20260519')
  prior.intent.status = 'waiting_approval'
  const session = {
    id: 's',
    name: '',
    channel: 'chat' as const,
    status: 'active' as const,
    messages: [],
    intents: [prior.intent],
    createdAt: 0,
    updatedAt: 0,
    agentId: 'mia',
  }
  const replacement = planTurn(state, 'mia', '不是这个，应该是 SC20260518', session)
  assert.deepEqual(
    replacement.flatMap((p) => p.calls.map((c) => [c.id, c.approval])),
    [['order.refund', true]],
  )
  state.agents[0].flowId = state.flows[0].id
  state.flows[0].nodes.find((n) => n.type === 'condition')!.value = 'intent=order.refund'
  const [read] = planTurn(state, 'mia', '不是这个，改查 SC20260518', session)
  assert.deepEqual(
    read.conditions?.map((c) => c.branch),
    ['no'],
  )
  assert.deepEqual(
    read.calls.map((c) => [c.id, c.approval]),
    [['order.query', false]],
  )
})

test('紧邻待补号的放弃语不激活写入，其他订单审批保持不变', async (t) => {
  const { guest, store } = await environment(t)
  for (const text of ['不用了', '不需要了', 'SC20260518，算了', '订单号 SC20260518，还是不办了']) {
    const { id } = await guest.call('/sessions', {}, 201)
    const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
    await send('申请退款 SC20260519')
    await send('取消另一笔订单')
    const session = store.getSession(id)!
    const pending = session.intents.at(-1)!
    assert.equal(pending.status, 'missing')
    await send(text)
    assert.equal(pending.status, 'cancelled', text)
    await send('SC20260518')
    const jobs = store.state.tasks.filter((j) => j.sessionId === id)
    assert.deepEqual(
      jobs.map((j) => [j.capabilityId, j.status]),
      [
        ['order.query', 'completed'],
        ['order.refund', 'waiting_approval'],
      ],
    )
  }
})
