import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, capabilityId, orderId as a, other as b } from './connectorFixture.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'
import { simulate } from '../server/explorationChecks.ts'

async function aliases(t: TestContext) {
  const f = await fixture(t)
  const base = f.env.store.state.rules.find((r) => r.id === 'alias-credit')!
  for (const [id, type, name] of [
    ['alias-return', 'service.return', '原路返还'],
    ['alias-after', 'service.aftercare', '售后退费'],
  ])
    await f.admin.call('/rules', { ...base, id, type, name, keywords: [name] })
  return f
}

const accepted = '费用已确认，请售后退费 ' + b
const cap = '手续费最多1元才可以办理返款 '

for (const first of [cap + b, '手续费有争议，办理返款 ' + b, '必须免手续费，办理返款 ' + b]) {
  test('同一退款动作的费用约束经重启、改名重提与回放仍然有效，确认后仅投递一次 · ' + first, async (t) => {
    const { env, admin, open, traffic } = await aliases(t)
    const v = await open()
    assert.deepEqual(
      planTurn(env.store.state, 'mia', first).flatMap((p) => p.calls),
      [],
    )
    await v.send(first)
    assert.equal(v.jobs().length, 0)
    await env.reopenWorkspace()
    for (const text of ['原路返还 ' + b, '售后退费 ' + b]) {
      await v.send(text)
      assert.equal(v.jobs().length, 0, text)
      const messageId = v.session().messages.findLast((m) => m.role === 'user')!.id
      const plans = prepareEvaluations(env.store.state)({
        id: 'alias-guard',
        agentId: 'mia',
        text,
        expected: 'unknown',
        origin: { kind: 'turn', sessionId: v.id, messageId },
      }).plan()
      assert.deepEqual(
        plans.flatMap((p) => p.calls),
        [],
        text,
      )
      const branch = await admin.call('/evaluations/branch', {
        sessionId: v.id,
        messageId,
        inputs: [text],
        sandbox: { tools: {} },
      })
      assert.deepEqual(branch.original, branch.branch[0], text)
      assert.deepEqual(branch.original.jobs, [], text)
    }
    await env.reopenWorkspace()
    await v.send(accepted)
    assert.equal(v.jobs().length, 1)
    assert.equal(v.current().status, 'waiting_approval')
    assert.equal(v.current().input.text, accepted)
    assert.equal(v.current().input.orderId, b)
    assert.equal(v.current().input.intent, 'service.aftercare')
    assert.equal(traffic.length, 0)
    await env.reopenWorkspace()
    const done = await v.approve()
    assert.deepEqual([done.status, done.attempts], ['completed', 1])
    assert.deepEqual(
      traffic.map((x) => [x.body.orderId, x.body.text]),
      [[b, accepted]],
    )
  })
}

test('只确认费用不能解除发货限制，直接办理也不表示同意费用上限', async (t) => {
  const { env, open, traffic } = await aliases(t)
  for (const [first, next] of [
    ['如果没有发货并且免手续费，办理返款 ' + b, accepted],
    [cap + b, '我不是问费用，直接给我退款 ' + b],
    [cap + b, '不是问手续费，办理退款 ' + b],
  ]) {
    const v = await open()
    await v.send(first)
    await env.reopenWorkspace()
    await v.send(next)
    assert.deepEqual(
      v.jobs().map((j) => j.capabilityId),
      [],
      next,
    )
  }
  assert.equal(traffic.length, 0)
  // The same imperative can end a plain enquiry with no price limit.
  const fresh = await open()
  await fresh.send('退款 ' + b + ' 手续费多少钱？')
  await fresh.send('不是问手续费，办理退款 ' + b)
  assert.equal(fresh.current().status, 'waiting_approval')
  assert.equal((await fresh.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((x) => x.body.orderId),
    [b],
  )
})

test('原申请的费用上限只撤销指定订单，重启后旧审批不可再派，邻单保留', async (t) => {
  const { env, admin, open, traffic } = await aliases(t)
  const v = await open()
  await v.send('办理返款 ' + a)
  const old = v.current().id
  await v.send('办理返款 ' + b)
  const kept = v.current().id
  assert.notEqual(old, kept)
  await v.send(cap + a)
  await env.reopenWorkspace()
  assert.equal(v.jobs().length, 2)
  assert.equal(v.jobs().find((j) => j.id === old)?.status, 'cancelled')
  assert.equal(v.jobs().find((j) => j.id === kept)?.status, 'waiting_approval')
  await admin.call('/tasks/' + old + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((x) => x.body.orderId),
    [b],
  )
})

test('有手续费就不办理只停止紧邻的同一业务申请，不补派或撤销邻单', async (t) => {
  const { env, admin, open, traffic } = await aliases(t)
  const v = await open()
  await v.send('办理返款 ' + a)
  const kept = v.current().id
  await v.send('办理返款 ' + b)
  const old = v.current().id
  assert.notEqual(old, kept)
  await v.send('有手续费就不办理')
  await env.reopenWorkspace()
  assert.equal(v.jobs().find((j) => j.id === old)?.status, 'cancelled')
  assert.equal(v.jobs().find((j) => j.id === kept)?.status, 'waiting_approval')
  await admin.call('/tasks/' + old + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
})

test('旧审批即使遗漏别名费用限制，重启后模拟预检和实际审批都必须复核原话', async (t) => {
  const { env, open, traffic } = await aliases(t)
  const v = await open()
  await v.send('办理返款 ' + b)
  assert.equal(v.current().capabilityId, capabilityId)
  v.session().messages.find((m) => m.role === 'user')!.text = cap + b
  await env.reopenWorkspace()
  assert.equal(
    simulate(env.store.state, v.current()).checks.find((c) => c.kind === 'plan')?.status,
    'blocked',
  )
  const done = await v.approve()
  assert.deepEqual([done.status, done.attempts], ['failed', 0])
  assert.equal(traffic.length, 0)

  // An older planner may have admitted a repeat despite a preceding fee
  // restriction. Keep the linked request and the task input intact.
  const history = await open()
  await history.send('你好')
  const request = '办理返款 ' + b
  await history.send(request)
  assert.equal(history.current().status, 'waiting_approval')
  const prior = history.session().messages.find((m) => m.role === 'user')!
  prior.text = cap + b
  prior.caseInfo = { ...prior.caseInfo, feeClarification: { operation: 'order.refund', orderId: b } }
  await env.reopenWorkspace()
  assert.equal(history.session().messages.findLast((m) => m.role === 'user')!.text, request)
  assert.equal(history.current().input.text, request)
  assert.equal(
    simulate(env.store.state, history.current()).checks.find((c) => c.kind === 'plan')?.status,
    'blocked',
  )
  const denied = await history.approve()
  assert.deepEqual([denied.status, denied.attempts], ['failed', 0])
  assert.equal(traffic.length, 0)
})
