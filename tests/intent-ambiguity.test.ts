import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planTurn, type Plan } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

function check(plans: Plan[], reason: string, candidates: string[]) {
  assert.ok(plans.length)
  for (const plan of plans) {
    const i = plan.intent
    assert.equal(i.status, 'missing', i.type)
    assert.ok(i.reason)
    assert.deepEqual(i.disambiguation, { reason, candidates })
    assert.deepEqual(plan.calls, [])
    assert.equal(plan.model, undefined)
    assert.equal(plan.handoff, undefined)
    assert.equal(plan.reply, undefined)
  }
}

test('同一触发词不能按优先级自动选业务，明确的专属触发词可单独消歧', () => {
  const state = seed(false)
  const cancel = state.rules.find((r) => r.type === 'order.cancel')!
  const query = state.rules.find((r) => r.type === 'logistics.query')!
  cancel.keywords.push('处理包件')
  query.keywords.push('处理包件')
  const plan = (s: string) => planTurn(state, 'mia', s)
  check(plan('处理包件 SC20260519'), 'collision', ['order.cancel', 'logistics.query'])
  assert.deepEqual(
    plan('处理包件，查物流 SC20260519').flatMap((p) => p.calls.map((c) => c.id)),
    ['logistics.query'],
  )
  cancel.enabled = false
  assert.deepEqual(
    plan('处理包件 SC20260519').flatMap((p) => p.calls.map((c) => c.id)),
    ['logistics.query'],
  )
})

test('明确二选一优先追问，多个订单或备选地址不带入首项，保留正常的并行读取和政策问答', () => {
  const state = seed(false)
  const plan = (s: string) => planTurn(state, 'mia', s)
  check(plan('查订单还是查物流 SC20260519'), 'choice', ['logistics.query', 'order.query'])
  check(plan('订单 SC20260519 取消或者申请退款'), 'choice', ['order.cancel', 'order.refund'])
  check(plan('查物流还是取消 SC20260519，顺便问退款政策'), 'choice', [
    'order.cancel',
    'logistics.query',
    'knowledge.query',
  ])
  check(plan('查订单 SC20260518，还是查订单 SC20260519'), 'slots', ['order.query'])
  check(plan('订单 SC20260518 地址改成杭州市西湖区，还是宁波市鄞州区'), 'slots', ['order.address'])
  check(plan('取消订单并退款 SC20260519'), 'competing', ['order.cancel', 'order.refund'])
  for (const s of ['取消订单 SC20260518、SC20260519', '取消订单 12345 或 67890'])
    check(plan(s), 'slots', ['order.cancel'])
  const address = plan('订单 SC20260518 地址改成杭州市西湖区或者宁波市鄞州区')
  check(address, 'slots', ['order.address'])
  assert.equal(address[0].intent.entities.address, undefined)
  assert.deepEqual(
    plan('查订单 SC20260518，再查物流 SC20260519').map((p) => p.intent.entities.orderId),
    ['SC20260519', 'SC20260518'],
  )
  assert.deepEqual(
    plan('退款还是取消需要什么条件？').flatMap((p) => p.calls.map((c) => c.id)),
    ['knowledge.query'],
  )
  assert.equal(plan('先查订单 SC20260518，没发货就取消').filter((p) => p.calls.length).length, 2)
  assert.equal(plan('还是查物流 SC20260519')[0].intent.status, 'matched')
})

test('部分转写和最终输入都不预取候选，单号和肯定词不能选择写操作，明确重述后恢复并关闭竞争组', async (t) => {
  const { admin, store } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const send = (text: string) => admin.call(path + '/messages', { text })
  const text = '查物流还是取消订单'
  await admin.call(path + '/partial', { text: text + ' SC20260518' })
  const session = store.getSession(id)!
  assert.equal(session.intents.at(-1)?.preloads, undefined)
  assert.equal(session.intents.at(-1)?.preview, undefined)
  await send(text)
  await send('SC20260518')
  await send('是')
  assert.equal(store.state.tasks.length, 0)
  assert.ok(
    session.intents.filter((i) => i.status === 'missing').every((i) => i.disambiguation?.reason === 'choice'),
  )
  await send('就查物流 SC20260519')
  assert.equal(session.intents.filter((i) => i.status === 'missing').length, 0)
  assert.deepEqual(
    store.state.tasks.map((j) => j.capabilityId),
    ['logistics.query'],
  )
})

test('明确选择恢复同组已给单号，无关变更不会继承候选单号', async (t) => {
  const { admin, store } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia' }, 201)
  const send = (text: string) => admin.call('/sessions/' + id + '/messages', { text })
  await send('查物流还是取消订单 SC20260519')
  const session = store.getSession(id)!
  const other = planTurn(store.state, 'mia', '帮我退款', session)
  assert.equal(other[0].intent.status, 'missing')
  assert.equal(other[0].calls.length, 0)
  await send('只查物流')
  assert.deepEqual(
    store.state.tasks.map((j) => [j.capabilityId, j.input.orderId]),
    [['logistics.query', 'SC20260519']],
  )
  assert.equal(
    session.intents.some((i) => i.status === 'missing'),
    false,
  )
})
