import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { fixture, capabilityId, orderId as a, other as b } from './connectorFixture.ts'

const stop = [
  '取消我的退款申请 ' + a,
  '请取消我刚才的退款申请 ' + a + '，手续费太贵了',
  '取消订单 ' + a + ' 的退款申请，费用太高了',
  '把我对订单 ' + a + ' 的退款申请取消掉',
  '我的退款申请请撤回，订单号是 ' + a,
  '请将订单 ' + a + ' 的退款申请取消',
  '我刚申请的退款请撤回，订单号是 ' + a,
  '把我刚提交的退款申请 ' + a + ' 取消掉吧',
  '订单号是 ' + a + '，请把刚才的退款申请取消掉',
  '我的退款申请请帮我取消一下，订单号 ' + a,
  '订单 ' + a + ' 的退款申请，请你撤回',
  '请把 ' + a + ' 那笔退款申请给我撤销',
  '我的退款申请想撤回，订单号 ' + a,
  '我刚才的退款申请 ' + a + ' 请取消，谢谢',
  '撤回 ' + a + ' 那个退款申请',
  '退款申请 ' + a + ' 麻烦取消一下',
]
const retain = [
  '我不想取消退款申请 ' + a,
  '我不希望取消订单 ' + a + ' 的退款申请',
  '你们可别把退款申请 ' + a + ' 取消了',
  '我的退款申请有办法取消吗？订单号 ' + a,
  '取消我的退款申请 ' + a + ' 需要手续费吗？',
  '我没让你取消退款申请 ' + a,
  '请不要撤回我之前的退款申请 ' + a,
  '订单 ' + a + ' 的退款申请取消了吗？',
]
const payment = [
  '帮我取消订单 ' + a + ' 这笔付款',
  '取消订单 ' + a + ' 上的那笔扣款',
  '取消订单 ' + a + ' 分期付款',
  '麻烦取消订单 ' + a + ' 这次的预扣款',
  '取消订单 ' + a + ' 付款提醒',
  '取消订单 ' + a + ' 微信支付',
  '取消订单 ' + a + ' 二次扣款',
  '取消订单 ' + a + ' 消费分期',
  '帮我取消订单 ' + a + ' 刚才那笔扣款',
  '取消订单 ' + a + ' 里面那笔支付',
  '麻烦取消订单 ' + a + ' 余额支付',
  '请取消订单 ' + a + ' 信用卡分期付款',
]

test('取消支付、询问或撤回退款申请均不能在预览中发起新的订单变更', () => {
  const state = seed(false)
  for (const text of [...stop, ...retain, ...payment]) {
    const calls = planTurn(state, 'mia', text).flatMap((p) => p.calls.filter((c) => c.approval))
    assert.deepEqual(calls, [], text)
  }
  for (const text of [
    '请帮我取消已付款的订单 ' + a,
    '请帮我取消已支付订单 ' + a,
    '我想取消已付款的订单 ' + a,
    '请取消这个已支付订单 ' + a,
    '帮我把已经付款的订单 ' + a + ' 取消吧',
    '订单 ' + a + ' 我已经支付过了，还是麻烦您取消一下',
    a + ' 是已付款订单，我要取消',
    '我已支付，请帮我把订单 ' + a + ' 取消一下',
    a + ' 已付款，订单请取消',
  ]) {
    const plans = planTurn(state, 'mia', text)
    assert.deepEqual(
      plans.flatMap((p) => p.calls.filter((c) => c.approval).map((c) => [c.id, p.intent.entities.orderId])),
      [['order.cancel', a]],
      text,
    )
  }
})

test('取消付款不留下撤单槽位，补报订单号也不能送审', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of [
    '取消订单付款提醒',
    '取消订单支付码',
    '请取消订单在线支付',
    '我想取消这笔订单的预付款',
    '取消我刚才的退款申请',
  ]) {
    const v = await open()
    await v.send(text)
    await v.send('订单号是 ' + a)
    assert.deepEqual(
      v.jobs().filter((j) => j.capabilityId === 'order.cancel' || j.capabilityId === capabilityId),
      [],
      text,
    )
  }
  assert.equal(traffic.length, 0)
})

test('只撤回明确指向的退款，同单撤单和另一单退款保留，重开后旧审批仍不可用', async (t) => {
  const { open, admin, env, traffic } = await fixture(t)
  const closed: string[] = []
  for (const text of stop) {
    const v = await open()
    await v.send('退款 ' + b)
    const other = v.current()
    await v.send('费用已确认，请退款 ' + a)
    const target = v.current()
    await v.send('取消订单 ' + a)
    const cancel = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
    assert.equal(target.input.orderId, a)
    await v.send(text)
    assert.equal(target.status, 'cancelled', text)
    assert.equal(other.status, 'waiting_approval', text)
    assert.equal(cancel.status, 'waiting_approval', text)
    assert.equal(v.jobs().length, 3, text)
    closed.push(target.id)
  }
  await env.reopenWorkspace()
  for (const id of closed) await admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
})

test('否定、疑问与支付对象不会撤回两笔既有审批，原退款仍可正常批准', async (t) => {
  const { open, traffic, response } = await fixture(t)
  const v = await open()
  await v.send('费用已确认，请退款 ' + a)
  const target = v.current()
  await v.send('取消订单 ' + a)
  const cancel = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
  for (const text of [...retain, ...payment]) {
    await v.send(text)
    assert.equal(target.status, 'waiting_approval', text)
    assert.equal(cancel.status, 'waiting_approval', text)
    assert.equal(v.jobs().filter((j) => j.status === 'waiting_approval').length, 2, text)
  }
  response.body = { operation: 'order.refund', orderId: a, success: true, status: 'refunded' }
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [a],
  )
})

test('旧支付指令被误建为撤单，拒绝审批时不能提示顾客重新询价', async (t) => {
  const { open, admin, env, traffic } = await fixture(t)
  const v = await open()
  await v.send('取消订单 ' + a)
  const job = v.jobs()[0]
  const m = v.session().messages.find((m) => m.role === 'user')!
  m.text = '取消订单 ' + a + ' 支付链接'
  job.input.text = m.text
  await env.reopenWorkspace()
  await admin.call('/tasks/' + job.id + '/approve', {})
  assert.equal(v.jobs()[0].status, 'failed')
  assert.equal(v.jobs()[0].attempts, 0)
  assert.equal(traffic.length, 0)
  const reply = v.session().messages.at(-1)!.text
  assert.match(reply, /原请求未确认该变更/)
  assert.doesNotMatch(reply, /费用|报价|询价/)
})
