import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

const binding = { action: 'rotate', agentId: 'mia' }
const text = '取消订单 SC20260518'
const review = (receiptId: string) => ({ receiptId, note: '已核实原交易流水' })

async function scenario(t: TestContext) {
  const fixture = await environment(t)
  const { admin } = fixture
  const { baseUrl, key } = await admin.call('/entry-settings', binding)
  async function request(path: string, input?: unknown, expected = 200, token = key) {
    const response = await fetch(baseUrl + path, {
      method: input ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const { sessionId } = await request('/messages', { text })
  const root = '/sessions/' + sessionId
  const { messages } = await request(root + '/messages')
  const receipt = { receiptId: randomUUID(), executedAt: Date.now() }
  const report = { ...receipt, turnId: messages[0].id, capabilityId: 'order.cancel' }
  const state = (): Promise<State> => admin.call('/state')
  const task = (await state()).tasks[0]
  const path = '/tasks/' + task.id + '/'
  return { fixture, admin, state, request, report, receipt, path, messages, root, sessionId }
}

test('端侧只登记已匹配的待批操作，重试、旧审批和重启都不重放写操作', async (t) => {
  const { fixture, admin, state, request, report, receipt, path, root, messages } = await scenario(t)
  const endpoint = root + '/actions'
  const decision = review(receipt.receiptId)
  await admin.call(path + 'accept', decision, 409)
  await request(endpoint, { ...report, review: 'accepted' }, 400)
  await request(endpoint, { ...report, executedAt: Date.now() + 60000 }, 400)
  await request(endpoint, { ...report, turnId: messages[1].id }, 404)
  await request(endpoint, { ...report, capabilityId: 'order.query' }, 404)
  await request(endpoint, report, 401, 'invalid')
  const saved = await Promise.all([request(endpoint, report), request(endpoint, report)])
  assert.deepEqual(saved, [{ ok: true }, { ok: true }])
  await request(endpoint, { ...report, executedAt: report.executedAt - 1 }, 409)
  await request(endpoint, { ...report, receiptId: randomUUID() }, 409)
  await fixture.reopenWorkspace()
  await request(endpoint, report)
  for (const action of ['approve', 'retry', 'cancel', 'resume', 'pause'])
    await admin.call(path + action, {}, 409)
  await admin.call(path + 'accept', review(randomUUID()), 409)
  await admin.call(path + 'accept', { ...decision, note: '  ' }, 400)
  const pending = (await state()).tasks[0]
  assert.equal(pending.status, 'waiting_approval')
  assert.equal(pending.receipt?.source, 'entry')
  assert.equal(pending.receipt?.review, undefined)
  await admin.call(path + 'accept', decision)
  await admin.call(path + 'reject', decision, 409)
  await fixture.reopenWorkspace()
  await admin.call(path + 'retry', {}, 409)
  const {
    tasks: [job],
    orders,
    events,
  } = await state()
  assert.equal(job.status, 'completed')
  assert.equal(job.receipt?.review, 'accepted')
  assert.equal(job.receipt?.reviewer, 'admin')
  assert.equal(job.receipt?.note, decision.note)
  assert.equal(job.attempts, 0)
  assert.equal(orders![0].status, '未发货')
  assert.deepEqual((await request(root + '/messages')).messages, messages)
  for (const name of ['receipt_reported', 'receipt_accepted'])
    assert.equal(events.filter((e) => e.type === 'execution.' + name).length, 1)
  assert.equal(
    events.some((e) => e.type === 'execution.dispatched'),
    false,
  )
})

test('密钥轮换、跨租户、员工权限和回执重复绑定均不能绕过审核，撤回后保留待核实项', async (t) => {
  const { fixture, admin, state, request, report, receipt, path, root, sessionId } = await scenario(t)
  const decision = review(receipt.receiptId)
  const password = randomUUID()
  await admin.call('/tenants', { name: '核实', slug: 'review', password }, 201)
  const foreign = fixture.browser(false, 'review')
  await foreign.call('/auth/login', { name: 'admin', password })
  const other = await foreign.call('/entry-settings', binding)
  await request(root + '/actions', report, 401, other.key)
  await foreign.call(path + 'receipt', receipt, 404)
  const operator = await fixture.account('operator')
  await operator.call(path + 'receipt', receipt, 403)
  await admin.call(path + 'receipt', receipt)
  await operator.call(path + 'accept', decision, 403)
  await fixture.guest.call(path + 'reject', decision, 403)
  const stop = await request('/messages', { sessionId, text: '不要取消了' })
  assert.match(stop.reply, /端侧执行回执.*人工核实/)
  assert.equal((await state()).tasks[0].status, 'waiting_approval')
  const next = await admin.call('/entry-settings', binding)
  await request(root + '/actions', report, 401)
  await request(root + '/actions', report, 404, next.key)
  await admin.call(path + 'accept', decision, 409)
  await admin.call(path + 'reject', decision, 409)
  await fixture.reopenWorkspace()
  const withdrawalAt = (await state()).tasks[0].receipt!.withdrawalAt
  assert.ok(withdrawalAt)
  await admin.call(path + 'reject', { ...decision, withdrawalAt })
  await fixture.reopenWorkspace()
  await admin.call(path + 'retry', {}, 409)
  const job = (await state()).tasks[0]
  assert.equal(job.status, 'failed')
  assert.equal(job.attempts, 0)
  assert.equal(job.receipt?.source, 'admin')
  assert.equal(job.receipt?.review, 'rejected')
  const { sessionId: second } = await request('/messages', { text }, 200, next.key)
  const newPath = '/tasks/' + (await state()).tasks.find((t) => t.sessionId === second)!.id + '/'
  await admin.call(newPath + 'receipt', receipt, 409)
  await admin.call(newPath + 'approve', {})
  await admin.call(newPath + 'receipt', { ...receipt, receiptId: randomUUID() }, 409)
})

for (const action of ['accept', 'reject', 'withdraw']) {
  test('多节点回执 ' + action + ' 只改变后继的执行资格', async (t) => {
    const { admin, guest } = await environment(t)
    const before: State = await admin.call('/state')
    const flow = before.flows[0]
    flow.nodes.find((n) => n.id === 'if')!.value = 'orderId=SC20260518'
    flow.nodes.push({ id: 'next', type: 'capability', value: 'logistics.query', label: '物流', x: 10, y: 10 })
    flow.edges.at(-1)!.target = 'next'
    flow.edges.push({ id: 'done', source: 'next', target: 'reply' })
    await admin.call('/flows', flow)
    await admin.call('/agents', { ...before.agents[0], flowId: flow.id })
    const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
    await guest.call('/sessions/' + id + '/messages', { text: '昨天的订单' })
    const [next, first] = ((await admin.call('/state')) as State).tasks
    const receipt = { receiptId: randomUUID(), executedAt: Date.now() }
    const path = '/tasks/' + first.id + '/'
    await admin.call('/tasks/' + next.id + '/receipt', receipt, 409)
    await admin.call(path + 'receipt', receipt)
    await admin.call('/tasks/' + next.id + '/approve', {})
    assert.equal((await admin.call('/state')).tasks[0].attempts, 0)
    if (action === 'withdraw') {
      await guest.call('/sessions/' + id + '/messages', { text: '停止' })
      const held: State = await admin.call('/state')
      assert.equal(held.tasks[1].status, 'waiting_approval')
      assert.equal(held.sessions[0].intents[0].status, 'waiting_approval')
    }
    await admin.call(path + (action === 'withdraw' ? 'accept' : action), {
      ...review(receipt.receiptId),
      withdrawalAt: (await admin.call('/state')).tasks[1].receipt.withdrawalAt,
    })
    const { tasks, sessions }: State = await admin.call('/state')
    assert.equal(tasks[1].attempts, 0)
    assert.equal(tasks[0].status, action === 'accept' ? 'completed' : 'cancelled')
    assert.equal(tasks[0].attempts, action === 'accept' ? 1 : 0)
    assert.equal(sessions[0].messages.filter((m) => m.role === 'system').length, action === 'accept' ? 1 : 0)
  })
}

test('登记和审核的审计写入失败均可完整回滚，并发裁决只提交一次', async (t) => {
  const { fixture, admin, state, receipt, path } = await scenario(t)
  const db = new DatabaseSync(join(fixture.dir, 'studio.sqlite'))
  const decision = review(receipt.receiptId)
  try {
    db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='execution.receipt_reported'
      BEGIN SELECT RAISE(ABORT,'test_failure'); END`)
    await admin.call(path + 'receipt', receipt, 400)
    assert.equal((await state()).tasks[0].receipt, undefined)
    db.exec('DROP TRIGGER refuse_audit')
    await admin.call(path + 'receipt', receipt)
    const snapshot = (await state()).tasks[0]
    db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='task.control'
      BEGIN SELECT RAISE(ABORT,'test_failure'); END`)
    await admin.call(path + 'accept', decision, 400)
    assert.deepEqual((await state()).tasks[0], snapshot)
    db.exec('DROP TRIGGER refuse_audit')
  } finally {
    db.close()
  }
  await fixture.reopenWorkspace()
  const outcomes = await Promise.allSettled([
    admin.call(path + 'accept', decision),
    admin.call(path + 'reject', decision),
  ])
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1)
  const refusal = outcomes.find((r) => r.status === 'rejected')
  assert.equal(refusal?.reason.actual, 409)
  const { tasks, events } = await state()
  assert.equal(tasks[0].attempts, 0)
  assert.equal(events.filter((e) => e.type === 'task.control').length, 1)
  assert.equal(events.filter((e) => /^execution\.receipt_(accepted|rejected)$/.test(e.type)).length, 1)
})
