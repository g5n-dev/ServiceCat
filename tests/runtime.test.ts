import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Generate } from '../models.ts'
import type { Session, State } from '../shared.ts'
import { createRuntime, planPreview } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { openStore } from '../server/store.ts'

export function newSession(state: State, id = 's') {
  const session: Session = {
    id,
    name: '测试',
    status: 'active',
    agentId: 'mia',
    channel: 'chat',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  return session
}
function setup(generate?: Generate) {
  const state = seed(false)
  const session = newSession(state)
  const events: { type: string; id?: string; data?: Record<string, unknown> }[] = []
  const runtime = createRuntime({
    state,
    emit(type, _id, data, id) {
      events.push({ type, id, data })
    },
    save() {},
    decrypt: (x) => x,
    generate:
      generate ??
      (async () => {
        throw new Error('不应调用模型')
      }),
  })
  if (generate)
    state.models.push({
      id: 'llm',
      name: '测试模型',
      model: 'test',
      provider: 'openai',
      baseUrl: 'http://localhost',
      kind: 'chat',
      active: true,
      hasKey: false,
      maxTokens: 64,
      timeoutMs: 5000,
      stream: true,
    })
  const send = (text: string) => runtime.send('s', text)
  return { runtime, state, session, events, send }
}

test('dry run classifies the built-in suite and never schedules work', () => {
  const { state, runtime } = setup()
  for (const e of state.evaluations)
    assert.equal(planPreview(state, e.agentId, e.text).intent.type, e.expected)
  assert.deepEqual(state.tasks, [])
  runtime.close()
})

test('partial revisions use one identity, order reads can preload, writes need an operator after disconnect', async () => {
  const { state, session, events, runtime, send } = setup()
  const first = runtime.partial('s', '帮我查一下昨天的订单')!
  assert.deepEqual(first.preview, { orderId: 'SC20260518', status: '未发货' })
  const next = runtime.partial('s', '帮我查一下昨天的订单，没发货就取消')!
  assert.equal(next.id, first.id)
  assert.equal(next.revision, 2)
  assert.equal(next.type, 'order.cancel')
  assert.equal(state.tasks.length, 0)
  await send('帮我查一下昨天的订单，没发货就取消')
  const write = state.tasks.find((t) => t.capabilityId === 'order.cancel')!
  assert.equal(state.tasks.length, 2)
  assert.equal(session.intents[0].revision, 3)
  assert.equal(write.status, 'waiting_approval')
  assert.ok(events.some((e) => e.type === 'execution.completed'))
  await send('好的')
  assert.equal(state.orders![0].status, '未发货')
  session.status = 'ended'
  runtime.task(write.id, 'approve')
  assert.throws(() => runtime.task(write.id, 'approve'))
  await delay(0)
  assert.equal(write.status, 'completed')
  assert.equal(state.orders![0].status, '已取消')
  assert.equal(session.status, 'ended')
  assert.ok(events.some((e) => e.type === 'execution.completed' && e.id === write.id))
  assert.equal(session.messages.at(-1)?.role, 'system')
  runtime.close()
})

test('collect missing slots, cancel a proposal and forget the rejected order', async () => {
  const { state, session, send, runtime } = setup()
  await send('请帮我取消订单')
  assert.equal(session.intents.at(-1)?.status, 'missing')
  assert.equal(state.tasks.length, 0)
  await send('订单号是 SC20260518')
  assert.equal(state.tasks[0].capabilityId, 'order.cancel')
  await send('不是这个订单，应该是 SC20260519')
  assert.equal(state.tasks.at(-1)?.status, 'cancelled')
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  await send('不要取消了')
  assert.equal(state.tasks[0].status, 'cancelled')
  await send('不是这个订单')
  await send('查看物流')
  assert.equal(session.intents.at(-1)?.status, 'missing')
  assert.equal(state.orders![0].status, '未发货')
  runtime.close()
})

test('low confidence, revoked capabilities, conditions, risk floor and hot policy changes are enforced', async () => {
  const { state, session, send, runtime } = setup()
  state.policy.minConfidence = 1
  await send('订单 SC20260518')
  assert.equal(session.intents.at(-1)?.status, 'blocked')
  assert.equal(state.tasks.length, 0)
  state.policy.minConfidence = 0.6
  state.policy.allowPredict = false
  assert.equal(runtime.partial('s', '查询昨天订单')?.preview, undefined)
  state.policy.approval = 'all'
  await send('昨天的订单')
  assert.equal(state.tasks[0].status, 'waiting_approval')
  state.agents[0].capabilityIds = state.agents[0].capabilityIds.filter((id) => id !== 'order.query')
  runtime.task(state.tasks[0].id, 'approve')
  await delay(0)
  assert.equal(state.tasks[0].status, 'failed')
  state.policy.approval = 'write'
  state.rules.find((r) => r.type === 'order.cancel')!.risk = 'low'
  state.capabilities.find((c) => c.id === 'order.cancel')!.risk = 'low'
  await send('SC20260519 未发货就取消')
  const job = state.tasks.find((t) => t.capabilityId === 'order.cancel')!
  assert.equal(job.status, 'waiting_approval')
  runtime.task(job.id, 'approve')
  await delay(0)
  assert.equal(job.status, 'failed')
  assert.equal(state.orders![1].status, '已发货')
  runtime.close()
})

test('a configured conversational model streams, ignores backchannels and stops immediately on interruption', async () => {
  const { state, session, events, runtime, send } = setup(async ({ signal, onToken, modelId, messages }) => {
    assert.equal(modelId, 'llm')
    assert.equal(messages[0].role, 'system')
    onToken('开头。', 'stream')
    await delay(20, null, { signal })
    onToken('结尾。', 'stream')
    return { text: '开头。结尾。', inputTokens: 4, outputTokens: 5 }
  })
  const turn = send('你好')
  await delay(1)
  assert.equal(session.messages.at(-1)?.text, '开头。')
  await send('嗯嗯')
  await turn
  assert.equal(session.messages.find((m) => m.role === 'assistant')?.text, '开头。结尾。')
  assert.ok(events.some((e) => e.type === 'model.completed'))
  await send('帮我查昨天的订单')
  assert.match(session.messages.at(-1)?.text || '', /未发货/)
  const second = send('我还有个新问题')
  await delay(2)
  const pending = session.pendingReply?.turnId
  assert.ok(pending)
  runtime.interrupt('s')
  await second
  assert.equal(session.pendingReply, undefined)
  assert.equal(events.find((e) => e.type === 'runtime.interrupted')?.data?.turnId, pending)
  assert.equal(events.filter((e) => e.type === 'model.first_token').length, 2)
  assert.equal(session.messages.at(-1)?.streaming, false)
  assert.equal(session.messages.at(-1)?.text, '开头。')
  assert.equal(state.tasks[0].status, 'completed')
  assert.equal(events.filter((e) => e.type === 'model.completed').length, 1)
  runtime.close()
})

test('model outage is visible and falls back to a local response', async () => {
  const { session, events, runtime, send } = setup(async () => {
    throw new Error('连接失败')
  })
  await send('您好')
  assert.equal(session.messages.at(-1)?.role, 'system')
  assert.match(session.messages.at(-2)?.text || '', /您好/)
  assert.ok(events.some((e) => e.type === 'model.failed'))
  runtime.close()
})

test('flow follows the selected branch, approval, dependent tasks and bound result template', async () => {
  const { state, session, send, runtime } = setup()
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  flow.nodes.find((n) => n.id === 'if')!.value = 'orderId=SC20260518'
  flow.nodes.find((n) => n.id === 'reply')!.value = '已核验 {{orderId}} · {{result}}'
  flow.nodes.push({ id: 'step2', type: 'capability', value: 'logistics.query', label: '物流', x: 10, y: 10 })
  flow.edges.at(-1)!.target = 'step2'
  flow.edges.push({ id: 'last', source: 'step2', target: 'reply' })
  await send('昨天的订单')
  assert.equal(state.tasks.length, 2)
  const [second, first] = state.tasks
  assert.equal(first.status, 'waiting_approval')
  runtime.task(second.id, 'approve')
  await delay(1)
  assert.equal(second.status, 'queued')
  runtime.task(first.id, 'approve')
  await delay(2)
  assert.equal(first.status, 'completed')
  assert.equal(second.status, 'completed')
  assert.match(session.messages.at(-1)?.text || '', /已核验 SC20260518/)
  flow.edges.push({ id: 'cycle', source: 'reply', target: 'call' })
  await send('订单 SC20260519')
  assert.equal(session.intents.at(-1)?.status, 'blocked')
  assert.equal(state.tasks.length, 2)
  runtime.close()
})

test('queue respects pause, resume, manual retry, and cancellation during a simulated delay', async (t) => {
  // Move simulated service time explicitly. A busy event loop must not
  // release the first worker before the operator has even pressed pause.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Node's timer mock replaces module properties, but the worker imports
  // a named binding from timers/promises. Restore both views after the test.
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.timers.reset()
    syncBuiltinESMExports()
  })
  const flush = () => new Promise<void>((done) => setImmediate(done))
  const { state, events, runtime, session, send } = setup()
  t.after(() => runtime.close())
  state.policy.maxConcurrent = 1
  state.policy.retries = 0
  session.simulation = { delayMs: 35, fail: true }
  const first = send('昨天的订单')
  await flush()
  assert.equal(state.tasks[0].status, 'running')
  runtime.interrupt('s')
  await first
  const second = send('查询物流 SC20260519')
  await flush()
  const [queued, running] = state.tasks
  assert.deepEqual([queued.status, queued.attempts, running.status], ['queued', 0, 'running'])
  runtime.task(queued.id, 'pause')
  await second
  assert.equal(queued.status, 'paused')
  t.mock.timers.tick(35)
  await flush()
  assert.equal(running.status, 'failed')
  session.simulation.fail = false
  runtime.task(queued.id, 'resume')
  await flush()
  assert.equal(queued.status, 'running')
  runtime.task(queued.id, 'cancel')
  await flush()
  assert.equal(queued.status, 'cancelled')
  runtime.task(running.id, 'retry')
  await flush()
  assert.equal(running.attempts, 2)
  assert.equal(running.status, 'running')
  t.mock.timers.tick(35)
  await flush()
  assert.equal(running.status, 'completed')
  assert.equal(queued.status, 'cancelled')
  assert.ok(events.some((e) => e.type === 'execution.retrying'))
})

function connectRuntime(dir: string) {
  const store = openStore(dir, false)
  const runtime = createRuntime({
    ...store,
    decrypt: (x) => x,
    generate: async () => {
      throw new Error()
    },
  })
  return {
    runtime,
    state: store.state,
    close() {
      runtime.close()
      store.close()
    },
  }
}

test('SQLite restart preserves approvals, resumes a committed task only once and quarantines uncertain writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-'))
  try {
    const initial = connectRuntime(dir)
    const session = newSession(initial.state)
    await initial.runtime.send('s', '取消订单 SC20260518')
    const job = initial.state.tasks[0]
    // The interrupted operation belongs to a separate application. A
    // second execution of the very same request is a conflict (see below).
    newSession(initial.state, 'other')
    await initial.runtime.send('other', '申请退款 SC20260519')
    const unsafeId = initial.state.tasks[0].id
    assert.notEqual(unsafeId, job.id)
    session.status = 'ended'
    initial.close()
    const pending = connectRuntime(dir)
    assert.equal(pending.state.tasks.find((t) => t.id === job.id)?.status, 'waiting_approval')
    pending.runtime.task(job.id, 'approve')
    const unsafe = pending.state.tasks.find((t) => t.id === unsafeId)!
    unsafe.safe = false
    unsafe.status = 'running'
    pending.close()
    const restarted = connectRuntime(dir)
    await delay(5)
    assert.equal(restarted.state.tasks.find((t) => t.id === job.id)?.status, 'completed')
    assert.equal(restarted.state.tasks.find((t) => t.id === unsafeId)?.status, 'uncertain')
    assert.throws(() => restarted.runtime.task(unsafeId, 'retry'))
    assert.equal(restarted.state.orders![0].status, '已取消')
    restarted.close()
    const final = connectRuntime(dir)
    assert.equal(
      final.state.events.filter((e) => e.type === 'execution.dispatched' && e.taskId === job.id).length,
      1,
    )
    assert.equal(final.state.tasks.find((t) => t.id === job.id)?.attempts, 1)
    final.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite restart blocks the approved job if another execution already claims its order request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-conflict-'))
  try {
    const initial = connectRuntime(dir)
    const session = newSession(initial.state)
    await initial.runtime.send('s', '取消订单 SC20260518')
    const job = initial.state.tasks[0]
    session.status = 'ended'
    initial.close()
    const pending = connectRuntime(dir)
    pending.runtime.task(job.id, 'approve')
    pending.state.tasks.push({ ...job, id: 'unsafe', safe: false, status: 'running' })
    pending.close()
    const restarted = connectRuntime(dir)
    try {
      await delay(5)
      const original = restarted.state.tasks.find((t) => t.id === job.id)!
      assert.deepEqual([original.status, original.attempts], ['failed', 0])
      assert.equal(restarted.state.tasks.find((t) => t.id === 'unsafe')?.status, 'uncertain')
      assert.throws(() => restarted.runtime.task('unsafe', 'retry'))
      assert.equal(restarted.state.orders![0].status, '未发货')
      assert.ok(!restarted.state.events.some((e) => e.type === 'execution.dispatched'))
    } finally {
      restarted.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stream emits accumulated text without per-token state commits; verified actions bypass model generation', async () => {
  const state = seed(false)
  const session = newSession(state)
  state.models.push({
    id: 'llm',
    name: '模型',
    model: 'test',
    provider: 'openai',
    baseUrl: 'http://localhost',
    kind: 'chat',
    active: true,
    hasKey: false,
    maxTokens: 128,
    timeoutMs: 5000,
    stream: true,
  })
  const chunks: string[] = []
  let saves = 0
  let calls = 0
  const runtime = createRuntime({
    state,
    save() {
      saves++
    },
    emit() {},
    decrypt: (x) => x,
    stream(id, _messageId, text) {
      assert.equal(id, 's')
      chunks.push(text)
    },
    generate: async ({ onToken }) => {
      calls++
      for (let n = 0; n < 128; n++) onToken('答')
      return { text: '答'.repeat(128), inputTokens: 1, outputTokens: 128 }
    },
  })
  await runtime.send('s', '您好')
  assert.equal(chunks.length, 128)
  assert.equal(chunks[63], '答'.repeat(64))
  assert.equal(saves, 2)
  assert.equal(session.messages.at(-1)?.streaming, false)
  await runtime.send('s', '查看订单 SC20260519')
  assert.equal(calls, 1)
  assert.match(session.messages.at(-1)?.text || '', /已发货/)
  assert.doesNotMatch(session.messages.at(-1)?.text || '', /[{}]/)
  runtime.close()
})

test('no task archive traversal after startup during approval, dispatch, correction or replay prevention', async () => {
  const state = seed(true)
  const session = newSession(state)
  // Forbid reading the entire task history after initialization. Journal writes
  // are allowed through unshift, and the UI still reads jobs newest first.
  // Wrap before indexing so this guard measures ordinary operation,
  // independent of recovery from a replacement journal.
  let initialized = false
  state.tasks = new Proxy(state.tasks, {
    get(target, key) {
      if (
        initialized &&
        (key === Symbol.iterator || ['map', 'filter', 'find', 'forEach', 'reduce'].includes(String(key)))
      )
        throw new Error('unexpected archive walk')
      return Reflect.get(target, key)
    },
  })
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: (x) => x,
    generate: async () => {
      throw new Error()
    },
  })
  initialized = true
  await runtime.send('s', '查订单 SC20260518')
  assert.equal(state.tasks[0].status, 'completed')
  await runtime.send('s', '帮我取消订单 SC20260518')
  await runtime.send('s', '不要取消了')
  assert.equal(state.tasks[0].status, 'cancelled')
  await runtime.send('s', '申请退款 SC20260518')
  runtime.task(state.tasks[0].id, 'approve')
  await delay(1)
  assert.equal(state.tasks[0].status, 'completed')
  assert.equal(session.intents.at(-1)?.status, 'completed')
  assert.throws(() => runtime.task(state.tasks[0].id, 'approve'))
  runtime.close()
})

test('a replaced journal or a replaced order task cannot authorize a dispatch from the old index', async () => {
  for (const replacement of ['journal', 'task']) {
    const { state, runtime, send } = setup()
    try {
      await send('查订单 SC20260519')
      await send('取消订单 SC20260518')
      const job = state.tasks[0]
      if (replacement === 'journal') state.tasks = [job, { ...job, id: 'duplicate', status: 'cancelled' }]
      else state.tasks[0] = { ...job, id: 'substitute' }
      runtime.task(job.id, 'approve')
      await delay(5)
      assert.deepEqual([job.status, job.attempts], ['failed', 0], replacement)
      assert.equal(state.orders![0].status, '未发货')
    } finally {
      runtime.close()
    }
  }
})

test('a completed query cannot restore a rejected order during slot filling', async () => {
  const { state, session, send, runtime } = setup()
  await send('查看订单 SC20260519')
  await send('不是这个订单')
  await send('请帮我改地址')
  assert.equal(session.intents.at(-1)?.status, 'missing')
  await send('SC20260518')
  assert.equal(session.intents.at(-1)?.status, 'missing')
  await send('上海市徐汇区一号楼')
  const job = state.tasks[0]
  assert.equal(job.input.address, '上海市徐汇区一号楼')
  assert.equal(job.input.orderId, 'SC20260518')
  runtime.task(job.id, 'approve')
  await delay(1)
  assert.equal(state.orders![0].address, '上海市徐汇区一号楼')
  runtime.close()
})

test('runtime hot-updates semantic backchannels, corrections, stop words and voice interruption mode', async () => {
  const { state, runtime, session, send, events } = setup(async ({ onToken, signal }) => {
    onToken('开始')
    await delay(12, null, { signal })
    return { text: '完成', inputTokens: 1, outputTokens: 1 }
  })
  session.channel = 'voice'
  state.interruption.backchannels = ['听到了']
  const first = send('您好')
  runtime.partial('s', '听到了！')
  await send('听到了')
  await first
  assert.equal(events.filter((e) => e.type === 'runtime.interrupted').length, 0)
  assert.equal(events.filter((e) => e.type === 'model.completed').length, 1)
  state.interruption.mode = 'off'
  const second = send('能帮我吗')
  runtime.partial('s', '查订单')
  await second
  assert.equal(events.filter((e) => e.type === 'runtime.interrupted').length, 0)
  state.interruption.mode = 'semantic'
  const third = send('您好')
  runtime.partial('s', '嗯')
  await third
  assert.equal(events.filter((e) => e.type === 'runtime.interrupted').length, 1)
  await send('帮我取消订单 SC20260518')
  state.interruption.corrections = ['换成这一笔']
  await send('换成这一笔 SC20260519')
  assert.equal(state.tasks[1].status, 'cancelled')
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  state.interruption.stops = ['中止所有']
  await send('中止所有')
  assert.equal(state.tasks[0].status, 'cancelled')
  assert.equal(state.orders![0].status, '未发货')
  runtime.close()
})

test('synchronous builtin lifecycle keeps queued durability and commits verification and result together', async () => {
  const state = seed(false)
  newSession(state)
  const commits: string[][] = []
  let pending: string[] = []
  const runtime = createRuntime({
    state,
    emit(type) {
      pending.push(type)
    },
    save() {
      commits.push(pending)
      pending = []
    },
    decrypt: (x) => x,
    generate: async () => {
      throw new Error('model not used')
    },
  })
  await runtime.send('s', '查订单 SC20260519')
  assert.equal(commits.length, 3)
  assert.ok(commits[0].includes('execution.queued'))
  assert.deepEqual(commits[1], ['execution.dispatched', 'execution.verifying', 'execution.completed'])
  assert.deepEqual(commits[2], ['response.generated'])
  runtime.close()
})

test('order no. answers a pending order clarification even after a separate query', async (t) => {
  for (const answer of ['order no. SC20260518', 'Order No: SC20260518', 'ORDER NUMBER SC20260518']) {
    const { state, session, send, runtime } = setup()
    t.after(() => runtime.close())
    await send('refund')
    const prior = session.intents.at(-1)!
    assert.equal(prior.status, 'missing')
    await send('查看物流 SC20260519')
    assert.equal(state.tasks[0].capabilityId, 'logistics.query')
    await send(answer)
    const job = state.tasks[0]
    assert.equal(job.capabilityId, 'order.refund', answer)
    assert.equal(job.status, 'waiting_approval')
    assert.equal(job.input.orderId, 'SC20260518')
    assert.equal(session.intents.at(-1)?.resumesId, prior.id)
    assert.equal(state.orders![0].status, '未发货')
  }
})

test('English refusals withdraw only the named operation and order, not the last pending request', async (t) => {
  const { state, session, events, send, runtime } = setup()
  t.after(() => runtime.close())
  await send('refund SC20260518')
  await send('cancel order SC20260518')
  await send('修改地址 SC20260518 地址改为上海市徐汇区天平路100号')
  const [address, cancel, refund] = state.tasks
  assert.deepEqual(
    state.tasks.map((t) => t.capabilityId),
    ['order.address', 'order.cancel', 'order.refund'],
  )
  await send("don't refund SC20260519")
  assert.match(session.messages.at(-1)!.text, /没有匹配/)
  assert.ok(state.tasks.every((t) => t.status === 'waiting_approval'))
  assert.ok(!events.some((e) => e.type === 'execution.cancelled'))
  runtime.partial('s', 'don’t refund')
  assert.equal(refund.status, 'waiting_approval')
  await send('don’t refund order no. SC20260518')
  assert.equal(refund.status, 'cancelled')
  assert.throws(() => runtime.task(refund.id, 'approve'))
  await send('don’t refund')
  await send('do not change my password')
  assert.equal(cancel.status, 'waiting_approval')
  assert.equal(address.status, 'waiting_approval')
  assert.equal(state.tasks.length, 3)
  assert.deepEqual(
    events.filter((e) => e.type === 'execution.cancelled').map((e) => e.id),
    [refund.id],
  )
  await send('do not cancel order SC20260518')
  assert.equal(cancel.status, 'cancelled')
  assert.equal(address.status, 'waiting_approval')
  await send('停止')
  assert.equal(address.status, 'cancelled')
  assert.equal(state.orders![0].status, '未发货')
})

test('denied missing writes cannot reappear from a subsequent bare number', async (t) => {
  for (const denial of [
    'I do not want a refund',
    'No refund',
    'Please don’t refund',
    'never refund',
    'no, thanks',
    "don't refund order no. SC20260518",
  ]) {
    const { state, session, send, runtime } = setup()
    t.after(() => runtime.close())
    await send('refund')
    const pending = session.intents.at(-1)!
    assert.equal(pending.status, 'missing')
    await send(denial)
    assert.equal(pending.status, 'cancelled', denial)
    assert.equal(state.tasks.length, 0, denial)
    await send('SC20260519')
    assert.deepEqual(
      state.tasks.map((t) => t.capabilityId),
      ['order.query'],
      denial,
    )
    assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  }
})

test('an unrelated English refusal keeps other missing requests and an explicit replacement uses its own order', async (t) => {
  const { state, session, send, runtime } = setup()
  t.after(() => runtime.close())
  await send('cancel order')
  const missing = session.intents.at(-1)!
  await send('refund')
  const rejected = session.intents.at(-1)!
  await send('I don’t want a refund')
  assert.equal(missing.status, 'missing')
  assert.equal(rejected.status, 'cancelled')
  await send('order no. SC20260518')
  assert.equal(session.intents.at(-1)?.resumesId, missing.id)
  const cancel = state.tasks[0]
  assert.equal(cancel.capabilityId, 'order.cancel')
  assert.equal(cancel.status, 'waiting_approval')
  await send("don't cancel order no. SC20260518, but refund SC20260519")
  assert.equal(cancel.status, 'cancelled')
  assert.equal(state.tasks.length, 2)
  assert.equal(state.tasks[0].capabilityId, 'order.refund')
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  assert.equal(state.tasks[0].status, 'waiting_approval')
})

test('停一下和别说了只停表达，不能撤单或清空待补参数。明确撤回仍按原策略执行', async (t) => {
  const { state, session, runtime, send } = setup()
  t.after(() => runtime.close())
  session.channel = 'voice'
  await send('帮我取消订单 SC20260518')
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  await send('停一下！')
  assert.equal(job.status, 'waiting_approval')
  assert.equal(job.attempts, 0)
  assert.equal(session.intents[0].contextClosed, undefined)
  assert.equal(session.messages.at(-1)?.role, 'user')
  await send('帮我查另外一单物流')
  const missing = session.intents.at(-1)!
  assert.equal(missing.status, 'missing')
  await send('别说了')
  assert.equal(missing.status, 'missing')
  await send('SC20260519')
  assert.equal(session.intents.at(-1)?.resumesId, missing.id)
  assert.equal(job.status, 'waiting_approval')
  await send('取消任务')
  assert.equal(job.status, 'cancelled')
})

test('有无首个 token 都能接续原问题，插话与片段留在原轮，迟到的生成结果不会覆盖', async (t) => {
  // A potentially factual prefix may still be inside the reply guard at interruption.
  for (const [partial, visible] of [
    ['', false],
    ['已经说到一半', false],
    ['只写了一半', true],
  ] as const) {
    const calls: Parameters<Generate>[0]['messages'][] = []
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const { runtime, session, send, events } = setup(async ({ onToken, messages }) => {
      calls.push(messages)
      if (calls.length === 1) {
        if (partial) onToken(partial, 'stream')
        await gate
        onToken('迟到的片段', 'stream')
      }
      return { text: '后续解答', inputTokens: 6, outputTokens: 2 }
    })
    t.after(() => runtime.close())
    session.channel = 'voice'
    const original = send('这个徽章应该怎样激活')
    const id = session.pendingReply!.turnId
    for (let n = 0; n < 20; n++) await send('嗯')
    runtime.partial('s', '我补充一下')
    const provisional = session.intents.at(-1)!
    assert.equal(provisional.status, 'provisional')
    runtime.interrupt('s')
    await send('请接着讲刚才的问题')
    resume()
    await original
    assert.equal(session.intents.at(-1)?.id, provisional.id)
    assert.equal(session.messages[0].caseInfo?.interrupted, true)
    assert.equal(
      session.messages.filter((m) => m.turnId === id && m.role === 'assistant').length,
      visible ? 1 : 0,
    )
    if (!visible && partial)
      assert.ok(!calls[1].some((m) => m.role === 'assistant' && m.content.includes(partial)))
    if (visible) {
      assert.equal(session.messages[1].text, partial)
      assert.equal(session.messages[1].interrupted, true)
      assert.ok(calls[1].some((m) => m.role === 'assistant' && m.content.includes(partial)))
    }
    assert.equal(session.messages.at(-1)?.text, '后续解答')
    assert.ok(!session.messages.some((m) => m.text.includes('迟到的片段')))
    assert.equal(calls[1][1].content, '这个徽章应该怎样激活')
    assert.match(calls[1][0].content, /被打断/)
    assert.equal(events.filter((e) => e.type === 'model.completed').length, 1)
  }
})

test('插话纠正只影响被打断的轮次，保留更早的待审批和补参请求', async (t) => {
  for (const partial of [false, true]) {
    const { runtime, session, state, send } = setup(async ({ onToken, signal }) => {
      onToken('灯泡激活需要', 'stream')
      await delay(3000, null, { signal })
      return { text: '这条不应送达', inputTokens: 3, outputTokens: 4 }
    })
    t.after(() => runtime.close())
    session.channel = 'voice'
    await send('帮我取消订单 SC20260518')
    const job = state.tasks[0]
    await send('另一单要退款')
    const missing = session.intents.at(-1)!
    assert.equal(missing.status, 'missing')
    const first = send('激活灯泡')
    const origin = session.pendingReply!.turnId
    if (partial) runtime.partial('s', '不对，我的意思是')
    await send('不对，我的意思是查物流 SC20260519')
    await first
    assert.equal(job.status, 'waiting_approval')
    assert.equal(session.intents[0].contextClosed, undefined)
    assert.equal(missing.status, 'missing')
    assert.equal(session.messages.find((m) => m.id === origin)?.caseInfo?.interrupted, true)
    assert.equal(session.intents.at(-1)?.type, 'logistics.query')
    await send('SC20260519')
    assert.equal(session.intents.at(-1)?.resumesId, missing.id)
  }
})

test('打断后说继续只读原审批状态，同一操作不重建，明确换订单才发起新申请', async (t) => {
  const { state, runtime, session, send } = setup()
  t.after(() => runtime.close())
  const first = send('取消订单 SC20260518')
  const origin = session.pendingReply!.turnId
  runtime.interrupt('s')
  await first
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  for (const text of ['继续取消订单', '继续', '再说一遍']) {
    await send(text)
    assert.equal(state.tasks.length, 1)
    assert.equal(job.status, 'waiting_approval')
    assert.equal(job.attempts, 0)
    assert.match(session.messages.at(-1)!.text, /审批/)
    assert.equal(session.messages.at(-2)?.caseInfo?.continuedFrom, origin)
  }
  await send('继续取消订单 SC20260519')
  assert.equal(state.tasks.length, 2)
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  assert.equal(job.status, 'waiting_approval')
})

test('打断后继续可取回原查询结果，任务仅执行一次，原轮 ID 不变', async (t) => {
  const { state, runtime, session, send } = setup()
  t.after(() => runtime.close())
  const first = send('查订单 SC20260518')
  const origin = session.pendingReply!.turnId
  runtime.interrupt('s')
  await first
  const job = state.tasks[0]
  for (let n = 0; n < 100 && job.status !== 'completed'; n++) await delay(10)
  assert.equal(job.status, 'completed')
  assert.equal(session.messages.length, 1)
  await send('接着说')
  assert.equal(state.tasks.length, 1)
  assert.equal(job.attempts, 1)
  assert.match(session.messages.at(-1)!.text, /SC20260518.*未发货/)
  assert.equal(session.messages[0].id, origin)
  assert.equal(session.messages.at(-2)?.caseInfo?.continuedFrom, origin)
  assert.ok(session.messages.at(-1)?.card)
})

test('只停播报时继续同一业务不重跑，完整回答仍按已答复处理', async (t) => {
  const { state, session, runtime, send } = setup()
  t.after(() => runtime.close())
  session.channel = 'voice'
  await send('取消订单 SC20260518')
  const [input, response] = session.messages
  runtime.interrupt('s')
  assert.equal(input.caseInfo?.interrupted, undefined)
  assert.equal(response.interrupted, undefined)
  await send('继续取消订单')
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].status, 'waiting_approval')
  assert.equal(session.messages.at(-2)?.caseInfo?.continuedFrom, input.id)
  assert.match(session.messages.at(-1)!.text, /审批/)
})

test('语音预判等待中的回执查询不会预览普通订单状态', (t) => {
  const { state, session, runtime } = setup()
  t.after(() => runtime.close())
  session.channel = 'voice'
  const flow = state.flows[0]
  state.agents[0].flowId = flow.id
  flow.nodes.push({ id: 'hold', type: 'wait', value: '500', x: 414, y: 250, label: '稍后查询' })
  flow.edges.find((e) => e.id === 'e3')!.target = 'hold'
  flow.edges.push({ id: 'held', source: 'hold', target: 'call' })
  assert.ok(runtime.partial('s', '查订单 SC20260519')?.preview)
  const draft = runtime.partial('s', '退款 SC20260519 的审核状态')
  assert.equal(draft?.inquiryFor, 'order.refund')
  assert.equal(draft?.preview, undefined)
  assert.equal(state.tasks.length, 0)
})
