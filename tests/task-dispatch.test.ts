import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { taskQueue } from '../server/taskQueue.ts'

function fixture(t: TestContext, delayMs = 0) {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '测试',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    intents: [],
    simulation: { delayMs, fail: false },
  }
  state.sessions.push(session)
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => assert.fail('无需凭证'),
    generate: async () => assert.fail('不调用模型'),
  })
  t.after(() => runtime.close())
  return { state, session, runtime, send: (text: string) => runtime.send(session.id, text) }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    assert.ok(Date.now() < deadline, '任务未按时结束')
    await delay(5)
  }
}

for (const change of ['撤回授权', '停用能力', '修改规则', '提高阈值'] as const)
  test('审批已通过但仿真仍在等待，' + change + '后不能继续执行原撤单', async (t) => {
    const { runtime, state, session, send } = fixture(t, 30)
    await send('取消订单 SC20260518')
    const task = state.tasks[0]
    assert.equal(task.status, 'waiting_approval')
    runtime.task(task.id, 'approve')
    // Yield to the scheduler's microtask before the artificial latency timer can fire.
    await Promise.resolve()
    assert.equal(task.status, 'running')
    assert.equal(state.orders![0].status, '未发货')
    const agent = state.agents[0]
    if (change === '撤回授权')
      state.agents[0] = {
        ...agent,
        capabilityIds: agent.capabilityIds.filter((id) => id !== task.capabilityId),
      }
    if (change === '停用能力') state.capabilities.find((c) => c.id === task.capabilityId)!.enabled = false
    if (change === '修改规则') state.rules.find((r) => r.id === 'order.cancel')!.priority++
    if (change === '提高阈值') state.policy = { ...state.policy, minConfidence: 1 }
    await until(() => task.status !== 'running')
    assert.equal(task.status, 'failed')
    assert.equal(task.result, undefined)
    assert.equal(state.orders![0].status, '未发货')
    assert.equal(session.messages.at(-1)?.role, 'system')
    assert.match(session.messages.at(-1)!.text, /配置或授权已变更|提高意图阈值/)
  })

test('仿真中策略改为全部审批，未发出的查询须重新进入待审批', async (t) => {
  const { runtime, state, session, send } = fixture(t, 30)
  const pending = send('查订单 SC20260519')
  await Promise.resolve()
  const task = state.tasks[0]
  assert.equal(task.status, 'running')
  state.policy = { ...state.policy, approval: 'all' }
  await pending
  assert.equal(task.status, 'waiting_approval')
  assert.equal(task.result, undefined)
  assert.match(session.messages.at(-1)!.text, /需人工审批/)
  runtime.task(task.id, 'approve')
  await until(() => task.status === 'completed')
  assert.match(session.messages.at(-1)!.text, /已发货/)
})

const mixed = '请帮我取消订单 SC20260518，然后告诉我营业时间'
test('同轮知识查询未结束时审批通过，撤单结果仅在汇总回复出现一次', async (t) => {
  const { runtime, state, session, send } = fixture(t, 30)
  const pending = send(mixed)
  await Promise.resolve()
  assert.equal(state.tasks.find((j) => j.capabilityId === 'knowledge.query')?.status, 'running')
  const cancel = state.tasks.find((j) => j.capabilityId === 'order.cancel')!
  runtime.task(cancel.id, 'approve')
  await pending
  assert.equal(cancel.status, 'completed')
  assert.equal(cancel.attempts, 1)
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ['user', 'assistant'],
  )
  assert.match(session.messages[1].text, /订单 SC20260518 已取消。\n/)
  runtime.interrupt(session.id)
  assert.equal(session.messages.length, 2)
})

test('批准后先打断原轮，仍在运行的撤单完成后只发一条业务结果', async (t) => {
  const { runtime, state, session, send } = fixture(t, 30)
  const pending = send(mixed)
  const cancel = state.tasks.find((j) => j.capabilityId === 'order.cancel')!
  runtime.task(cancel.id, 'approve')
  await Promise.resolve()
  assert.equal(cancel.status, 'running')
  runtime.interrupt(session.id)
  await pending
  await until(() => cancel.status === 'completed')
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ['user', 'system'],
  )
  assert.equal(session.messages[1].turnId, session.messages[0].id)
  assert.match(session.messages[1].text, /订单 SC20260518 已取消。/)
})

test('撤单已完成后打断尚未返回的同轮查询，补发撤单回执且不重放已出站的 HTTP 请求', async (t) => {
  const { runtime, state, session, send } = fixture(t)
  let calls = 0
  const peer = createServer((_req, res) => {
    calls++
    res.setHeader('content-type', 'application/json')
    res.write('{"message":"')
  })
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => {
    peer.closeAllConnections()
    peer.close()
  })
  const cap = state.capabilities.find((c) => c.id === 'knowledge.query')!
  Object.assign(cap, {
    kind: 'http',
    method: 'GET',
    url: 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/hours',
  })
  const incoming = once(peer, 'request', { signal: AbortSignal.timeout(3000) })
  const pending = send(mixed)
  const [, res] = await incoming
  const cancel = state.tasks.find((j) => j.capabilityId === 'order.cancel')!
  runtime.task(cancel.id, 'approve')
  await until(() => cancel.status === 'completed')
  assert.equal(session.messages.length, 1)
  // Revocation affects future dispatch, never the already transmitted read.
  cap.enabled = false
  runtime.interrupt(session.id)
  runtime.interrupt(session.id)
  await pending
  res.end('营业中"}')
  const read = state.tasks.find((j) => j.capabilityId === 'knowledge.query')!
  await until(() => read.status !== 'running')
  assert.equal(read.status, 'completed')
  assert.equal(calls, 1)
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ['user', 'system'],
  )
  assert.equal(session.messages[1].turnId, session.messages[0].id)
  assert.match(session.messages[1].text, /订单 SC20260518 已取消。/)
})

test('排在前面的智能体达到专属并发上限时，后续其他智能体仍可按自身策略派发', async (t) => {
  const { runtime, state, session } = fixture(t, 30)
  state.policy = { ...state.policy, agentId: session.agentId, maxConcurrent: 1 }
  state.agents.push({ ...state.agents[0], id: 'other' })
  state.sessions.push(
    { ...session, id: 'same', intents: [], messages: [] },
    { ...session, id: 'other', agentId: 'other', intents: [], messages: [], simulation: undefined },
  )
  const all = Promise.all(state.sessions.map((s) => runtime.send(s.id, '查订单 SC20260519')))
  await Promise.resolve()
  const status = (id: string) => state.tasks.find((task) => task.sessionId === id)?.status
  const initial = [status(session.id), status('same'), status('other')]
  await all
  assert.deepEqual(initial, ['running', 'queued', 'completed'])
  assert.ok(state.tasks.every((task) => task.status === 'completed' && task.attempts === 1))
})

test('其他智能体在途请求不占用专属策略名额，先后顺序不应改变调度结果', async (t) => {
  const { runtime, state, session } = fixture(t, 30)
  state.policy = { ...state.policy, agentId: session.agentId, maxConcurrent: 1 }
  state.agents.push({ ...state.agents[0], id: 'other' })
  state.sessions.unshift({ ...session, id: 'other', agentId: 'other', intents: [], messages: [] })
  const all = Promise.all(state.sessions.map((s) => runtime.send(s.id, '查订单 SC20260519')))
  await Promise.resolve()
  const running = state.tasks.filter((task) => task.status === 'running').length
  await all
  assert.equal(running, 2)
})

test('专属策略和默认策略共用池上限，切换生效对象会重算在途任务', () => {
  const state = seed(false)
  state.policy = { ...state.policy, agentId: 'a', maxConcurrent: 1 }
  const byId = new Map(['a1', 'a2', 'b1', 'b2', 'b3', 'b4'].map((id) => [id, { id, agentId: id[0] }]))
  const workers = new Map<string, AbortController>()
  const queue = taskQueue(state, byId, workers)
  for (const job of byId.values()) queue.add(job)
  const pump = () =>
    queue.drain(
      () => false,
      (job) => workers.set(job.id, new AbortController()),
    )
  pump()
  assert.deepEqual([...workers.keys()], ['a1', 'b1', 'b2', 'b3'])
  state.policy = { ...state.policy, agentId: 'b' }
  workers.delete('b1')
  pump()
  assert.deepEqual([...workers.keys()], ['a1', 'b2', 'b3', 'a2'])
  workers.delete('b2')
  pump()
  assert.equal(queue.size, 1)
  workers.delete('b3')
  pump()
  assert.equal(queue.size, 0)
  assert.ok(workers.has('b4'))
})
