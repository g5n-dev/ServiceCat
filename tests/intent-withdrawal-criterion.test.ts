import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, good, orderId as a, other as b } from './connectorFixture.ts'
import { isScopedStandaloneCommand } from '../server/mixedWithdrawal.ts'

test('统一撤回范围判据：判据函数正反例', () => {
  for (const text of [
    '请撤回' + b + '的退款申请，其他的不要动',
    '请撤回' + b + '的退款申请，其余的别动。',
    '请撤回' + b + '的退款申请，其他的先不要动。',
    '请撤回' + b + '的退款申请其他的不要动',
    '请撤回' + b + '的退款申请 其他都别动',
    '请撤回' + b + '的退款申请，其他先别动',
    '请撤回' + b + '的退款申请；其余别动！',
  ])
    assert.equal(isScopedStandaloneCommand(text), true, text)
  for (const text of [
    '请撤回' + b + '的退款申请，保留取消订单申请',
    '请撤回' + b + '的退款申请',
    '请撤回' + b + '的退款申请，其他申请也看一下',
    '请撤回' + b + '的退款申请，其他都别动吗',
    '请撤回' + b + '的退款申请，其他都别动，再撤回另一笔',
  ])
    assert.equal(isScopedStandaloneCommand(text), false, text)
})

test('普通会话明确指认且其他不动：直接关闭，零外部投递', async (t) => {
  const f = await fixture(t)
  f.response.body = good
  const v = await f.open()
  await v.send()
  await v.send('退款 ' + b)
  const job = v.current()
  assert.equal(job.status, 'waiting_approval')
  await v.send('请撤回' + b + '的退款申请，其他的不要动')
  const latestId = v.session().messages.findLast((m) => m.role === 'user')!.id
  assert.equal(v.current().status, 'cancelled')
  assert.equal(v.current().withdrawalRequest?.messageId, latestId)
  assert.equal(f.traffic.length, 0)
})

test('普通会话无标点也明确指认且其他不动：直接关闭，零外部投递', async (t) => {
  const f = await fixture(t)
  f.response.body = good
  const v = await f.open()
  await v.send()
  await v.send('退款 ' + b)
  await v.send('请撤回' + b + '的退款申请其他都别动')
  assert.equal(v.current().status, 'cancelled')
  assert.equal(f.traffic.length, 0)
})

test('人工接待有异议：保持保护，不关闭不投递，批准返回409', async (t) => {
  const f = await fixture(t)
  f.response.body = good
  const v = await f.open()
  await v.send()
  await v.send('退款 ' + b)
  const taskId = v.current().id
  // The customer disputes the refund during a human handover.
  await f.guest.call('/sessions/' + v.id + '/takeover', {})
  await v.send('请撤回' + b + '的退款申请')
  await f.admin.call('/sessions/' + v.id + '/resume', {})
  const job = () => f.env.store.state.tasks.find((j) => j.id === taskId)!
  assert.equal(job().status, 'waiting_approval')
  assert.equal(job().approvedAt, undefined)
  // A stale/blank approval is rejected; nothing reaches the warehouse.
  await f.admin.call('/tasks/' + taskId + '/approve', {}, 409)
  assert.equal(job().status, 'waiting_approval')
  assert.equal(f.traffic.length, 0)
  void a
})
