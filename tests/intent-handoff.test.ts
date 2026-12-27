import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Flow } from '../shared.ts'
import { environment } from './httpFixture.ts'

const query = 'order.query'
const refund = 'order.refund'
const safe = '正在为您转接人工客服。'
const corrected = '已转交人工客服。'
const receipt = '订单 SC20260518 已退款。'
const request = '如果没发货才退款 SC20260518'

async function scenario(
  t: TestContext,
  steps = [refund],
  text = request,
  transfer = safe,
  earlyApproval = false,
) {
  const env = await environment(t)
  const { admin, guest } = env
  const flow: Flow = {
    id: 'deferred-handoff',
    name: '末步转接',
    enabled: true,
    nodes: [{ id: 'start', type: 'trigger', label: '入口', value: '*', x: 0, y: 0 }],
    edges: [],
  }
  for (const [i, value] of [...steps, transfer].entries()) {
    const id = 'step-' + i
    flow.edges.push({ id: 'edge-' + i, source: flow.nodes.at(-1)!.id, target: id })
    flow.nodes.push({
      id,
      type: i === steps.length ? 'handoff' : 'capability',
      label: id,
      value,
      x: 200 * (i + 1),
      y: 0,
    })
  }
  if (earlyApproval) {
    const last = flow.edges.at(-1)!
    flow.nodes.push({ id: 'wait', type: 'wait', value: '500', label: '等待', x: 300, y: 100 })
    flow.edges.push({ id: 'after-wait', source: 'wait', target: last.target })
    last.target = 'wait'
  }
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...env.store.state.agents.find((a) => a.id === 'mia'), flowId: flow.id })
  const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
  const path = '/sessions/' + id + '/'
  const send = (text: string) => guest.call(path + 'messages', { text })
  const session = () => env.store.getSession(id)!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id).reverse()
  const messages = () => session().messages.filter((m) => m.role !== 'user')
  const events = () =>
    env.store.state.events.filter((e) => e.sessionId === id && e.type === 'session.handoff')
  const act = (index: number, action = 'approve', body: object = {}, status = 200) =>
    admin.call('/tasks/' + jobs()[index].id + '/' + action, body, status)
  function noHandoff(status = 'active') {
    assert.equal(session().status, status)
    assert.equal(events().length, 0)
    assert.ok(messages().every((m) => m.text !== safe && m.text !== corrected))
  }
  const pending = send(text)
  if (earlyApproval) {
    for (let i = 0; i < 500 && !jobs().length; i++) await delay(5)
    assert.ok(session().pendingReply)
    await act(0)
  }
  await pending
  return { env, session, jobs, events, messages, act, noHandoff, send, path }
}

for (const steps of [[query, refund], [refund, query], [refund]]) {
  test('审批后只在末步转接一次，重启保留每条回执和引用 ' + steps.join(' → '), async (t) => {
    const { env, session, jobs, events, messages, act, noHandoff } = await scenario(
      t,
      steps,
      request,
      '退款已经到账。',
    )
    const turnId = session().messages[0].id
    assert.deepEqual(
      jobs().map((j) => j.capabilityId),
      steps,
    )
    for (let i = 0; i < steps.length; i++) {
      noHandoff()
      await env.reopenWorkspace()
      noHandoff()
      await act(i)
      assert.equal(jobs()[i].status, 'completed')
    }
    const last = jobs().at(-1)!
    assert.equal(session().status, 'human')
    assert.deepEqual(
      events().map((e) => [e.intentId, e.taskId]),
      [[last.intentId, last.id]],
    )
    assert.equal(messages().at(-1)!.text, corrected)
    assert.equal(messages().filter((m) => m.text === receipt).length, 1)
    assert.equal(messages().length, steps.length + 2)
    assert.ok(messages().every((m) => m.turnId === turnId && !m.text.includes('到账')))
    const before = JSON.stringify(messages())
    await env.reopenWorkspace()
    await act(steps.length - 1, 'approve', {}, 400)
    assert.equal(events().length, 1)
    assert.equal(session().status, 'human')
    assert.equal(JSON.stringify(messages()), before)
  })
}

for (const [action, status] of [
  ['pause', 'paused'],
  ['end', 'ended'],
  ['takeover', 'human'],
] as const) {
  test('已切换接待状态后迟到的审批不会再次转接 ' + action, async (t) => {
    const { env, path, act, noHandoff } = await scenario(t)
    await env.admin.call(path + action, {})
    await act(0)
    await env.reopenWorkspace()
    noHandoff(status)
  })
}

test('条件不成立、用户撤回、取消末步均不能触发转接', async (t) => {
  const fail = await scenario(t, [refund], request.replace('518', '519'))
  await fail.act(0)
  assert.equal(fail.jobs()[0].status, 'failed')
  fail.noHandoff()
  const revoked = await scenario(t, [query, refund])
  await revoked.act(0)
  await revoked.send('不要退款 SC20260518')
  assert.equal(revoked.jobs()[1].status, 'cancelled')
  revoked.noHandoff()
  const cancelled = await scenario(t, [refund, query])
  await cancelled.act(0)
  await cancelled.act(1, 'cancel')
  assert.equal(cancelled.messages().filter((m) => m.text === receipt).length, 1)
  cancelled.noHandoff()
})

test('核实端侧执行后仅转接，不重放退款或重复发送回执', async (t) => {
  const { act, noHandoff, session, messages, env, events } = await scenario(t)
  const receiptId = randomUUID()
  const evidence = { receiptId, executedAt: Date.now() }
  await act(0, 'receipt', evidence)
  noHandoff()
  await act(0, 'accept', { receiptId, note: '核对退款回执' })
  await env.reopenWorkspace()
  await act(0, 'receipt', evidence)
  assert.equal(session().status, 'human')
  assert.equal(events().length, 1)
  assert.deepEqual(
    messages()
      .slice(1)
      .map((m) => m.text),
    [safe],
  )
  assert.equal(env.store.state.orders![0].status, '未发货')
})

test('立即查询分支由当前回复转接，任务回执不重复转接', async (t) => {
  const { session, messages, events } = await scenario(t, [query], '查订单 SC20260518')
  assert.equal(session().status, 'human')
  assert.equal(events().length, 1)
  assert.deepEqual(
    messages().map((m) => m.text),
    [safe],
  )
})

test('撤回后管理员即使认可已在端侧执行的退款，也不能执行转接', async (t) => {
  const { act, send, noHandoff, jobs, env } = await scenario(t)
  const receiptId = randomUUID()
  await act(0, 'receipt', { receiptId, executedAt: Date.now() })
  await send('不要退款 SC20260518')
  const withdrawalAt = jobs()[0].receipt?.withdrawalAt
  assert.ok(withdrawalAt)
  await act(0, 'accept', { receiptId, withdrawalAt, note: '客户撤回前已执行，需人工核实退款。' })
  await env.reopenWorkspace()
  assert.equal(jobs()[0].status, 'completed')
  noHandoff()
})

test('转接事务失败同时回滚退款、成功回执和会话，重试仍需审批且只转接一次', async (t) => {
  const { env, session, act, messages, noHandoff, jobs, events } = await scenario(t)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER fail_handoff BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='session.handoff' BEGIN SELECT RAISE(ABORT,'test_handoff_failed'); END",
    )
    await act(0)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_handoff')
    db.close()
  }
  for (const restart of [false, true]) {
    if (restart) await env.reopenWorkspace()
    noHandoff()
    assert.equal(jobs()[0].status, 'failed')
    assert.equal(env.store.state.orders![0].status, '未发货')
    assert.equal(messages().filter((m) => m.text === receipt).length, 0)
  }
  await act(0, 'retry')
  assert.equal(jobs()[0].status, 'waiting_approval')
  noHandoff()
  await act(0)
  assert.equal(session().status, 'human')
  assert.equal(messages().filter((m) => m.text === receipt).length, 1)
  assert.equal(events().length, 1)
})

test('同轮等待中审批不重复播报失败，成功则分别保留实际回执和一次转接', async (t) => {
  const fail = await scenario(t, [refund], request.replace('518', '519'), safe, true)
  fail.noHandoff()
  assert.equal(fail.jobs()[0].status, 'failed')
  assert.equal(fail.messages().length, 1)
  const success = await scenario(t, [refund], request, safe, true)
  assert.deepEqual(
    success.messages().map((m) => m.text),
    [receipt, safe],
  )
  assert.equal(success.events().length, 1)
})
