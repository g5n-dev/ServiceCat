import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, capabilityId as cap, orderId as a, other as b } from './connectorFixture.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { orderAttempts } from '../receiptHistory.ts'

const refundA = '我同意手续费，申请退款 ' + a
const refundB = '费用已确认，请退款 ' + b
const revokeA = '请撤回订单 ' + a + ' 的手续费授权'
const unsafe = [
  '取消订单 ' + a + ' 的自动支付',
  '取消自动支付 ' + a,
  '取消订单 ' + a + ' 的自动 支付',
  '取消订单 ' + a + ' 的扣费协议',
  '取消订单 ' + a + ' 的免密支付',
  '取消订单 ' + a + ' 的订阅',
  '取消订单 ' + a + ' 的退款',
  a + ' 的扣款请取消',
  '请帮我取消订单 ' + a + ' 的手续费吧',
  'Cancel order ' + a + ' auto-renewal',
  'Please cancel the payment authorization for order ' + a,
  '我想取消订单 ' + a + ' 的扣费许可',
  '取消订单 ' + a + ' 的授权怎么操作？',
  '取消订单 ' + a + ' 要先授权吗',
  '我说要取消订单 ' + a + ' 的代扣授权了吗？',
  '取消订单 ' + a + ' 的支付授权',
  '取消订单 ' + a + ' 的自动扣款',
  '取消订单 ' + a + ' 的退款授权',
  '请取消 ' + a + ' 的扣费',
  '取消 ' + a + ' 的手续费',
  '你能把订单 ' + a + ' 的扣费授权取消吗',
  '请不要取消订单 ' + a + ' 的扣款授权',
  '订单 ' + a + ' 的手续费授权不要取消',
  '怎么撤回订单 ' + a + ' 的手续费授权',
  '撤回 ' + a + ' 的手续费授权，保留 ' + a + ' 的申请',
]
const direct = [
  '现在请撤回 ' + a + ' 的手续费授权，保留 ' + b,
  '我要取消订单 ' + a + ' 的手续费授权，退款 ' + b + ' 继续办',
  '订单 ' + a + ' 的手续费授权请取消',
  '把 ' + a + ' 的扣费授权取消',
  a + ' 退款手续费的授权取消一下',
  a + ' 的费用授权我撤回',
  '我撤回订单 ' + a + ' 退款的手续费授权',
  '撤回退款订单 ' + a + ' 的手续费授权',
  '请取消订单 ' + a + ' 的手续费授权，谢谢',
  '请取消订单 ' + a + ' 的代扣授权',
  '取消 ' + a + ' 的授权扣款',
  '取消 ' + a + ' 的手续费扣款授权',
  '我不是要取消订单 ' + a + '，是取消手续费授权',
  '只撤回 ' + a + ' 的手续费授权，别动 ' + b,
]

test('授权对象或意图不清时保留待审，不将取消费用误作撤单', async (t) => {
  const { open, traffic } = await fixture(t)
  const v = await open()
  await v.send(refundA)
  const task = v.current()
  for (const text of unsafe) {
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.status === 'waiting_approval')
        .map((j) => j.id),
      [task.id],
      text,
    )
  }
  assert.equal(task.attempts, 0)
  assert.equal(traffic.length, 0)
})

test('无上下文预览不能把授权对象提取为新的写命令', () => {
  const state = seed(false)
  for (const text of [...direct, ...unsafe]) {
    assert.deepEqual(
      planTurn(state, 'mia', text).flatMap((p) => p.calls.filter((c) => c.approval)),
      [],
      text,
    )
  }
  for (const text of ['我授权你取消订单 ' + a, '我同意收取手续费，请取消订单 ' + a, '取消订单 ' + a]) {
    assert.deepEqual(
      planTurn(state, 'mia', text).flatMap((p) => p.calls.filter((c) => c.approval).map((c) => c.id)),
      ['order.cancel'],
      text,
    )
  }
})

test('倒装、礼貌后缀和指定业务只撤对应扣费授权，另一笔保留，旧链接无法批准', async (t) => {
  const { open, admin, traffic } = await fixture(t)
  for (const text of direct) {
    const v = await open()
    await v.send(refundA)
    const first = v.current()
    await v.send(refundB)
    const second = v.current()
    await v.send(text)
    assert.deepEqual(
      v.jobs().map((j) => [j.id, j.status, j.attempts]),
      [
        [second.id, 'waiting_approval', 0],
        [first.id, 'cancelled', 0],
      ],
      text,
    )
    const message = v.session().messages.findLast((m) => m.role === 'user')!
    assert.equal(message.caseInfo?.feeClarification?.intentId, first.intentId, text)
    await admin.call('/tasks/' + first.id + '/approve', {}, 400)
  }
  assert.equal(traffic.length, 0)
})

test('旧工作区已生成的错误撤单在重开后仍须复核授权对象', async (t) => {
  const { open, admin, env, traffic } = await fixture(t)
  const v = await open()
  await v.send('取消订单 ' + a)
  const task = v.jobs()[0]
  assert.equal(task.status, 'waiting_approval')
  const m = v.session().messages.find((m) => m.role === 'user')!
  m.text = '订单 ' + a + ' 的手续费授权请取消'
  task.input.text = m.text
  await env.reopenWorkspace()
  await admin.call('/tasks/' + task.id + '/approve', {})
  assert.equal(v.jobs()[0].attempts, 0)
  assert.equal(v.jobs()[0].status, 'failed')
  assert.equal(traffic.length, 0)
})

test('未承诺费用的普通退款不能被措辞相似的授权撤回关闭', async (t) => {
  const { open, traffic } = await fixture(t)
  const v = await open()
  await v.send()
  await v.send('订单 ' + a + ' 的手续费授权请取消')
  assert.deepEqual(
    v.jobs().map((j) => [j.capabilityId, j.status]),
    [[cap, 'waiting_approval']],
  )
  assert.match(v.session().messages.at(-1)!.text, /未找到|未撤回/)
  assert.equal(traffic.length, 0)
})

test('撤回甲的手续费授权并查询乙，回执与原申请分别定位，不新增变更', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of [
    '撤销 ' + a + ' 的手续费授权，查一下 ' + b + ' 的物流',
    '查订单 ' + b + '；' + revokeA,
  ]) {
    const v = await open()
    await v.send(refundA)
    await v.send(text)
    assert.equal(v.current().status, 'cancelled', text)
    const read = v.jobs().find((j) => j.input.orderId === b)
    assert.equal(read?.capabilityId, text.startsWith('查') ? 'order.query' : 'logistics.query')
    assert.equal(read?.status, 'completed')
    assert.equal(v.jobs().length, 2)
    assert.match(v.session().messages.at(-1)!.text, /已撤回/)
    assert.ok(v.session().messages.at(-1)!.text.includes(b))
  }
  assert.equal(traffic.length, 0)
})

async function quoted(t: TestContext) {
  const f = await fixture(t)
  await f.admin.call(
    '/knowledge/tenant/documents/fee',
    { title: '退款手续费', content: '退款手续费每笔五元。', keywords: ['退款', '手续费'], publish: true },
    200,
    'PUT',
  )
  const v = await f.open()
  for (const id of [a, b]) {
    await v.send('退款 ' + id + ' 手续费多少？')
    assert.match(v.session().messages.at(-1)!.text, /五元/)
  }
  await v.send(refundA)
  assert.equal(v.current().status, 'waiting_approval')
  return { ...f, v }
}

for (const text of [revokeA + '；' + refundB, refundB + '。' + revokeA])
  test('独立授权与撤回次序不影响历史核价、回放及投递 · ' + text, async (t) => {
    const { v, admin, env, traffic } = await quoted(t)
    const old = v.current()
    await v.send(text)
    const fresh = v.current()
    assert.equal(old.status, 'cancelled')
    assert.equal(fresh.status, 'waiting_approval')
    assert.equal(fresh.input.orderId, b)
    assert.equal(fresh.input.text, refundB)
    assert.equal((await admin.call(v.path() + '/fee-quote')).valid, true)
    assert.equal(
      orderAttempts(v.session(), v.jobs(), {})?.find((row) => row.task.id === fresh.id)?.task.input.text,
      refundB,
    )
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    const replay = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: anchor.id,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(replay.original, replay.branch[0])
    assert.equal(replay.original.jobs.length, 1)
    assert.equal(traffic.length, 0)
    await env.reopenWorkspace()
    await admin.call('/tasks/' + old.id + '/approve', {}, 400)
    assert.equal((await v.approve()).status, 'completed')
    assert.deepEqual(
      traffic.map((r) => [r.body.orderId, r.body.text]),
      [[b, refundB]],
    )
  })

test('甲单无匹配授权或已撤回，空撤回范围不能吞掉乙单独立查询或撤其他申请', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const fresh of [true, false]) {
    const v = await open()
    if (!fresh) {
      await v.send(refundA)
      await v.send(revokeA)
    }
    await v.send(refundB)
    const task = v.current()
    await v.send(revokeA + '；查物流 ' + b)
    assert.equal(task.status, 'waiting_approval')
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId === 'logistics.query')
        .map((j) => [j.input.orderId, j.status]),
      [[b, 'completed']],
    )
    const reply = v.session().messages.at(-1)!.text
    assert.ok(reply.includes(a) && reply.includes(b), reply)
    assert.match(reply, /未找到/)
  }
  assert.equal(traffic.length, 0)
})

test('重复撤回甲时乙的申请仍需独立收到报价，不能借用甲的历史', async (t) => {
  const { v, open, traffic } = await quoted(t)
  await v.send(revokeA)
  await v.send(revokeA + '；' + refundB)
  assert.equal(v.current().input.orderId, b)
  assert.equal(v.current().status, 'waiting_approval')
  const fresh = await open()
  await fresh.send(revokeA + '；' + refundB)
  assert.equal(fresh.jobs().length, 0)
  const reply = fresh.session().messages.at(-1)!.text
  assert.ok(reply.includes(a) && reply.includes(b), reply)
  assert.match(reply, /未找到/)
  assert.match(reply, /报价/)
  assert.equal(traffic.length, 0)
})

test('旧对话漏撤授权时，重开核价与批准均阻止旧退款，不会因为没有旧撤回标记继续投递', async (t) => {
  const { v, admin, traffic, env } = await quoted(t)
  const task = v.current()
  await v.send('你们的营业时间')
  const ignored = v.session().messages.findLast((m) => m.role === 'user')!
  ignored.text = '订单 ' + a + ' 的手续费授权请取消'
  assert.equal(ignored.caseInfo?.feeClarification, undefined)
  await env.reopenWorkspace()
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, false)
  assert.equal((await v.approve()).status, 'failed')
  assert.equal(v.current().attempts, 0)
  assert.equal(task.attempts, 0)
  assert.equal(traffic.length, 0)
})

test('事后只问怎么撤回，或者明确指定另一笔，不会导致原申请复核失效', async (t) => {
  const { v, admin, env, traffic, response } = await quoted(t)
  response.body = { operation: 'order.refund', orderId: a, success: true, status: 'refunded' }
  await v.send('订单 ' + a + ' 的手续费授权请取消吗？')
  await v.send('撤回订单 ' + b + ' 的扣费授权')
  await env.reopenWorkspace()
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, true)
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [a],
  )
})

test('旧单先撤、新单重提后再次明确撤回，不能把先前已经关闭的申请当成第二个候选', async (t) => {
  const { v, admin, env, traffic } = await quoted(t)
  const old = v.current()
  await v.send('撤回退款 ' + a)
  assert.equal(old.status, 'cancelled')
  await v.send(refundA)
  const current = v.current()
  assert.notEqual(old.id, current.id)
  assert.equal(current.status, 'waiting_approval')
  await v.send('营业时间')
  const ignored = v.session().messages.findLast((m) => m.role === 'user')!
  ignored.text = '我撤回订单 ' + a + ' 退款的手续费授权'
  assert.ok(ignored.createdAt > old.updatedAt)
  await env.reopenWorkspace()
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, false)
  assert.equal((await v.approve()).status, 'failed')
  assert.equal(v.current().attempts, 0)
  assert.equal(traffic.length, 0)
})
