import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { revokedFee, skipsFeeQuestion } from '../server/feeWithdrawal.ts'
import { refundWithdrawalClause } from '../server/submissionScope.ts'
import { fixture, capabilityId, orderId as a, other as b } from './connectorFixture.ts'

const stop = [
  '撤回 ' + a + ' 的退款申请，不要撤回 ' + b + ' 的退款申请',
  '我不想取消 ' + b + ' 的退款申请。取消 ' + a + ' 的退款申请',
  '撤回 ' + a + ' 的退款申请；' + b + ' 的退款申请是否还在审批？',
  '撤回 ' + a + ' 的退款申请，不要撤回 ' + a + ' 的取消订单申请',
  '不要撤回 ' + a + ' 的取消订单申请，撤回 ' + a + ' 的退款申请',
  '请撤销我对订单 ' + a + ' 提交的退款申请',
  '订单 ' + a + ' 的退款申请我决定撤回',
  '我想把 ' + a + ' 退款申请撤掉',
]
const mandates = [
  '撤回订单 ' + a + ' 的手续费授权，保留订单 ' + b + ' 的手续费授权',
  '不要撤回 ' + b + ' 的手续费授权，撤回 ' + a + ' 的手续费授权',
  '取消 ' + a + ' 的手续费授权；' + b + ' 的退款申请是否撤回了？',
  '仅撤销订单 ' + a + ' 退款的手续费授权',
  '撤回 ' + a + ' 退款的手续费授权，撤单申请保持不变',
]
const unclear = [
  '不要撤回退款申请 ' + a,
  '不准取消我的退款申请 ' + a,
  '我只是问能不能取消退款申请 ' + a,
  '取消订单 ' + a + ' 的退款申请要多久',
  '我在考虑取消退款申请 ' + a,
  '撤回 ' + a + ' 的退款申请，不要撤回 ' + a + ' 的退款申请',
  '撤回 ' + a + ' 的手续费授权，保留 ' + a + ' 的手续费授权',
  '撤回 ' + a + ' 的手续费授权，撤回 ' + b + ' 的手续费授权',
  '请撤回 ' + a + ' 的手续费授权吗？',
  '请不要，撤回退款申请 ' + a,
  '我没说，撤回退款申请 ' + a,
  '我没有同意，撤回退款申请 ' + a,
  '我是问，取消退款申请 ' + a,
  '我哪有说要撤回退款申请 ' + a,
  '撤回退款申请 ' + a + '，保留退款申请 ' + a,
  '撤回 ' + a + ' 的退款申请，保留 SC2026 0519 的退款申请',
]
test('确认撤回的子句保留原始单号，禁止跨对象、否定、断号和冲突', () => {
  for (const text of stop) {
    const clause = refundWithdrawalClause(text)
    assert.ok(clause && text.includes(clause) && clause.includes(a) && !clause.includes(b), text)
  }
  for (const text of mandates) assert.equal(revokedFee(text)?.orderId, a, text)
  for (const text of unclear) {
    assert.equal(refundWithdrawalClause(text), undefined, text)
    assert.equal(revokedFee(text), undefined, text)
  }
})
test('撤回原申请与撤销费用授权分别按业务和订单定位，重启后只有乙可投递', async (t) => {
  const { open, env, admin, traffic } = await fixture(t)
  const cancelled: string[] = []
  let remaining!: Awaited<ReturnType<typeof open>>
  for (const text of [...stop, ...mandates]) {
    const v = await open()
    await v.send('费用已确认，请退款 ' + a)
    const target = v.current()
    await v.send('费用已确认，请退款 ' + b)
    const peer = v.current()
    await v.send(text)
    assert.equal(target.status, 'cancelled', text)
    assert.equal(peer.status, 'waiting_approval', text)
    assert.equal(v.jobs().filter((j) => j.capabilityId === capabilityId).length, 2, text)
    cancelled.push(target.id)
    remaining = v
  }
  await env.reopenWorkspace()
  for (const id of cancelled) await admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
  assert.equal((await remaining.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((m) => m.body.orderId),
    [b],
  )
})
test('否定和问句不撤回退款，撤销费用授权不能撤回没有授权的申请', async (t) => {
  const { open, traffic } = await fixture(t)
  const v = await open()
  await v.send('退款 ' + a)
  const original = v.current()
  for (const text of [...unclear, ...mandates]) {
    await v.send(text)
    assert.equal(original.status, 'waiting_approval', text)
    assert.equal(v.jobs().filter((j) => j.capabilityId === capabilityId).length, 1, text)
  }
  assert.equal(traffic.length, 0)
})
test('停止询价和取消支付不产生申请或遗留槽位，完整确认可以重新发起', async (t) => {
  const { open, traffic } = await fixture(t)
  const s = seed(false)
  for (const text of [
    '退款 ' + a + '，费用不用问了',
    '费用别问了，给我退款 ' + a,
    '取消订单 ' + a + '，手续费我先不问了',
    '取消订单 ' + a + ' 原支付方式',
    '取消订单 ' + a + ' 刚刚那笔刷卡扣款',
    '取消订单 ' + a + ' 一笔重复的支付',
    '帮忙取消订单 ' + a + ' 本月的扣费',
    '取消订单 ' + a + ' 这笔已经扣过的款',
    '取消订单 ' + a + ' 那笔转账',
    '取消订单 ' + a + ' 首期分期还款',
    '取消订单 ' + a + ' 预付的钱',
  ]) {
    assert.deepEqual(
      planTurn(s, 'mia', text).flatMap((p) => p.calls.filter((c) => c.approval)),
      [],
      text,
    )
    const v = await open()
    await v.send(text)
    if (skipsFeeQuestion(text)) assert.match(v.session().messages.at(-1)!.text, /明确确认费用/, text)
    await v.send(b)
    assert.equal(
      v.jobs().some((j) => j.capabilityId === capabilityId || j.capabilityId === 'order.cancel'),
      false,
      text,
    )
    await v.send('费用已确认，请退款 ' + a)
    assert.equal(v.current().status, 'waiting_approval', text)
    assert.equal(v.current().input.orderId, a, text)
  }
  assert.equal(traffic.length, 0)
})

test('撤回服务别名只改变对应申请，不能从一段否定或疑问中截取肯定指令', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of ['请取消 ' + a + ' 的办理返款申请', '撤回办理返款 ' + a + '；不要撤回退款申请 ' + b]) {
    const v = await open()
    await v.send('费用已确认，请办理返款 ' + a)
    const alias = v.current()
    await v.send('退款 ' + b)
    const other = v.current()
    for (const q of [
      '如何取消 ' + a + ' 的办理返款申请？',
      '不要撤回办理返款申请 ' + a,
      '能不能撤回办理返款 ' + a,
      '撤回办理返款 ' + a + '，保留办理返款 ' + a,
      '保留办理返款 ' + a + '，撤回办理返款 ' + a,
      '撤回办理返款 ' + a + ' 需要多久',
    ]) {
      await v.send(q)
      assert.equal(alias.status, 'waiting_approval', q)
    }
    await v.send(text)
    assert.equal(alias.status, 'cancelled', text)
    assert.equal(other.status, 'waiting_approval', text)
  }
  assert.equal(traffic.length, 0)
})
