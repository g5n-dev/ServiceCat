import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import type { Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('管理员撤销待审批的取消申请，原轮仅收到一次终态回执，实时推送和重启后的历史一致', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('取消订单 SC20260518')
  await send('你好')
  const before: State = await admin.call('/state')
  const task = before.tasks.find((j) => j.capabilityId === 'order.cancel')!
  assert.equal(task.status, 'waiting_approval')
  assert.equal(task.attempts, 0)
  const [turn, approval] = before.sessions[0].messages
  assert.match(approval.text, /需人工审批/)
  await reopenWorkspace()
  const path = '/tasks/' + task.id + '/cancel'
  const stream = await guest.events()
  try {
    assert.equal((await stream.read()).type, 'snapshot')
    await admin.call(path, {})
    await admin.call(path, {}, 400)
    const after: State = await admin.call('/state')
    const job = after.tasks.find((j) => j.id === task.id)!
    assert.equal(job.status, 'cancelled')
    assert.equal(job.attempts, 0)
    assert.equal(after.orders!.find((o) => o.id === 'SC20260518')?.status, '未发货')
    assert.equal(
      after.events.filter((e) => e.taskId === task.id && e.type === 'execution.cancelled').length,
      1,
    )
    const receipts = after.sessions[0].messages.filter((m) => m.role === 'system')
    assert.equal(receipts.length, 1)
    const [receipt] = receipts
    assert.equal(receipt.turnId, turn.id)
    assert.match(receipt.text, /SC20260518 的取消申请已撤销，未执行取消操作/)
    assert.doesNotMatch(receipt.text, /订单 SC20260518 已取消/)
    assert.equal(receipt.card, undefined)
    const patch = await stream.read()
    assert.equal(patch.type, 'patch')
    assert.deepEqual(patch.data.sessions[0].messages.at(-1), {
      id: receipt.id,
      role: 'system',
      text: receipt.text,
      createdAt: receipt.createdAt,
    })
  } finally {
    await stream.cancel()
  }
  const customer = await guest.call('/state')
  await reopenWorkspace()
  assert.deepEqual((await guest.call('/state')).sessions[0].messages, customer.sessions[0].messages)
})

test('客户主动更正和撤回各自由当前轮次答复，不叠加管理员取消回执', async (t) => {
  const { guest, admin } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
  for (const text of ['取消订单 SC20260518', '不是这个订单，应该是 SC20260519', '不要取消了']) {
    await guest.call('/sessions/' + id + '/messages', { text })
  }
  const state: State = await admin.call('/state')
  assert.deepEqual(
    state.tasks.map((t) => t.status),
    ['cancelled', 'cancelled'],
  )
  assert.deepEqual(
    state.sessions[0].messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'],
  )
})

function runtimeFixture(t: TestContext) {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '访客',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  state.sessions.push(session)
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => '',
    generate: async () => assert.fail('应仅使用本地规则'),
  })
  t.after(() => runtime.close())
  return { state, session, runtime }
}

test('模拟延迟中撤回已审批写操作，未派发到外部时不向客户声称已提交', async (t) => {
  const { state, session, runtime } = runtimeFixture(t)
  session.simulation = { delayMs: 2000, fail: false }
  const before = structuredClone(state.orders)
  await runtime.send(session.id, '取消订单 SC20260518')
  const job = state.tasks[0]
  runtime.task(job.id, 'approve')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(job.status, 'running')
  await runtime.send(session.id, '不要取消订单 SC20260518')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(job.status, 'cancelled')
  assert.deepEqual(state.orders, before)
  assert.equal(session.messages.at(-1)?.role, 'assistant')
  assert.doesNotMatch(session.messages.at(-1)!.text, /已提交|人工核实/)
})

test('原轮仍在等待任务时被取消，智能体直接答复且不重复追加系统回执', async (t) => {
  const { state, session, runtime } = runtimeFixture(t)
  const response = runtime.send(session.id, '取消订单 SC20260518')
  assert.equal(state.tasks[0].status, 'waiting_approval')
  runtime.task(state.tasks[0].id, 'cancel')
  await response
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ['user', 'assistant'],
  )
  assert.match(session.messages[1].text, /撤销|任务已取消/)
})

test('前序被撤销，已提前获批的后序步骤自动停止，整条流程只发送一条取消回执', async (t) => {
  const { state, session, runtime } = runtimeFixture(t)
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  flow.nodes.find((n) => n.id === 'if')!.value = 'orderId=SC20260518'
  flow.nodes.push({ id: 'next', type: 'capability', value: 'logistics.query', label: '物流', x: 10, y: 10 })
  flow.edges.at(-1)!.target = 'next'
  flow.edges.push({ id: 'done', source: 'next', target: 'reply' })
  await runtime.send(session.id, '昨天的订单')
  const [next, first] = state.tasks
  runtime.task(next.id, 'approve')
  assert.equal(next.status, 'queued')
  runtime.task(first.id, 'cancel')
  assert.ok(state.tasks.every((j) => j.status === 'cancelled' && j.attempts === 0))
  const receipts = session.messages.filter((m) => m.role === 'system')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].turnId, session.messages[0].id)
})
