import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
import type { TurnCall } from '../conversation.ts'
import { createRuntime, planPreview } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

function setup(t: TestContext) {
  const state = seed(false)
  const session: Session = {
    id: 'turn',
    agentId: 'mia',
    channel: 'phone',
    status: 'active',
    name: '语音',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  const plans: Record<string, unknown>[] = []
  const tokens: string[] = []
  const runtime = createRuntime({
    state,
    emit(type, _session, data) {
      if (type === 'planning.ready' && data) plans.push(data)
    },
    save() {},
    decrypt(secret) {
      tokens.push(secret)
      return 'token'
    },
    generate: async () => assert.fail('工具结果无需模型润色'),
  })
  state.models.push({
    id: 'chat',
    kind: 'chat',
    model: 'test',
    name: 'test',
    active: true,
    baseUrl: '',
    provider: 'openai',
    stream: true,
    maxTokens: 30,
    timeoutMs: 1000,
    hasKey: false,
  })
  t.after(() => runtime.close())
  const last = () => session.messages.findLast((m) => m.role === 'user')!.caseInfo!.dispatch!
  return {
    state,
    session,
    runtime,
    plans,
    tokens,
    last,
    partial: (text: string) => runtime.partial(session.id, text),
    send: (text: string) => runtime.send(session.id, text),
  }
}

function countOrderLookups(state: ReturnType<typeof seed>) {
  let lookups = 0
  state.orders = new Proxy(state.orders!, {
    get(target, key, receiver) {
      if (key === 'findIndex') lookups++
      return Reflect.get(target, key, receiver)
    },
  })
  return () => lookups
}

test('临时转写先拟答，终稿仅增加标点时沿用同一结果，不提前投递或复制私密话术', async (t) => {
  const { state, session, partial, send, last, tokens } = setup(t)
  const text = '查物流 SC20260519'
  const lookups = countOrderLookups(state)
  const first = partial(text)?.preloads?.calls[0]
  assert.equal(first?.replyCandidate, true)
  assert.equal(first?.outcome, 'prepared')
  assert.equal(partial(text + '？')?.preloads?.calls.at(-1)?.sourceRevision, 1)
  assert.equal(state.tasks.length, 0)
  assert.equal(session.messages.length, 0)
  await send(text + '。')
  assert.equal(lookups(), 1)
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].input.text, text + '。')
  assert.equal(state.tasks[0].attempts, 1)
  assert.deepEqual(tokens, [])
  assert.equal(session.messages.at(-1)?.text, (state.tasks[0].result as { message: string }).message)
  assert.match(session.messages.at(-1)!.text, /杭州转运中心/)
  assert.equal(last().partial, 1)
  assert.deepEqual(
    last()
      .calls?.filter((c) => c.replyCandidate)
      .map((c) => [c.revision, c.outcome, c.taskId]),
    [
      [1, 'discarded', undefined],
      [2, 'reused', state.tasks[0].id],
    ],
  )
  assert.doesNotMatch(JSON.stringify(last()), /SC20260519|转运中心|西湖区/)
})

test('只有唯一明确的只读请求能提前拟答，改口、低置信、权限变化均撤销旧候选', async (t) => {
  const { state, session, runtime, partial, send, last } = setup(t)
  const text = '查订单 SC20260518'
  for (const input of [
    '查询昨天的订单',
    '查订单 SC20260',
    '查订单 SC20260518，查物流 SC20260519',
    '查订单 SC20260518 还是 SC20260519',
    '取消订单 SC20260518',
    '营业时间',
  ])
    assert.ok(!partial(input)?.preloads?.calls.some((c) => c.replyCandidate))
  assert.equal(partial(text)?.preloads?.calls.at(-1)?.replyCandidate, true)
  assert.equal(runtime.partial(session.id, text, { confidence: 0.1 }), null)
  assert.equal(session.intents.at(-1)?.preloads?.calls.at(-1)?.outcome, 'discarded')
  assert.equal(state.tasks.length, 0)
  partial(text)
  await send('查订单 SC20260519')
  assert.equal(last().partial, 0)
  assert.equal(last().calls?.find((c) => c.replyCandidate)?.outcome, 'discarded')
  assert.match(session.messages.at(-1)!.text, /SC20260519/)
  partial(text)
  state.policy.allowPredict = false
  await send(text)
  assert.equal(last().calls?.find((c) => c.replyCandidate)?.outcome, 'discarded')
  assert.equal(last().partial, 0)
  assert.equal(partial(text)?.preloads, undefined)
})

test('正式文本和语音走同一任务链，临时结果仅能复用一次，指标不复制私密参数', async (t) => {
  const { state, session, plans, partial, send, last } = setup(t)
  const text = '查订单 SC20260519'
  partial(text)
  assert.equal(state.tasks.length, 0)
  await send(text)
  const { calls, dropped, ...counts } = last()
  assert.deepEqual(counts, { direct: 1, prepared: 1, reused: 1, partial: 1, bound: 0, planMs: last().planMs })
  assert.equal(dropped, 0)
  assert.deepEqual(
    calls?.map((c) => [c.phase, c.outcome, c.taskId]),
    [
      ['partial', 'reused', state.tasks[0].id],
      ['direct', 'dispatched', state.tasks[0].id],
    ],
  )
  assert.ok(last().planMs >= 0)
  assert.equal(plans[0].turnId, session.messages[0].id)
  assert.equal(plans[0].candidates, 1)
  assert.equal(plans[0].prepared, 1)
  assert.doesNotMatch(JSON.stringify(plans), /SC20260519|西湖区/)
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].attempts, 1)
  assert.match(session.messages.at(-1)!.text, /已发货/)
  await send(text)
  assert.equal(last().partial, 0)
  assert.equal(last().reused, 1)
  assert.equal(state.tasks.length, 2)
  partial('查询订单 SC20260518')
  await send(text)
  assert.equal(last().partial, 0)
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  await send('营业时间')
  assert.equal(last().reused, 1)
  assert.match(session.messages.at(-1)!.text, /21:00/)
})

test('临时结果在修订、策略关闭、订单变化、等待审批时失效；高风险操作不会提前执行', async (t) => {
  const { state, session, send, partial, last } = setup(t)
  const query = '查询订单 SC20260518'
  partial(query)
  state.policy.allowPredict = false
  await send(query)
  assert.equal(last().prepared, 0)
  assert.equal(last().direct, 1)
  state.policy.allowPredict = true
  partial(query)
  state.orders![0].address = '浙江省宁波市'
  await send(query)
  assert.equal(last().partial, 0)
  assert.deepEqual(
    last().calls?.map((c) => [c.phase, c.outcome]),
    [
      ['partial', 'stale'],
      ['final', 'reused'],
      ['direct', 'dispatched'],
    ],
  )
  assert.equal((state.tasks[0].result as { address: string }).address, '浙江省宁波市')
  partial(query)
  const turn = send(query)
  state.orders![0].status = '备货中'
  await turn
  assert.equal(last().prepared, 1)
  assert.equal(last().reused, 0)
  assert.match(session.messages.at(-1)!.text, /备货中/)
  state.policy.approval = 'all'
  assert.equal(partial(query)?.preview, undefined)
  await send(query)
  assert.equal(last().direct, 0)
  assert.equal(last().prepared, 0)
  state.policy.approval = 'write'
  partial(query)
  await send('取消订单 SC20260518')
  assert.equal(last().prepared, 0)
  assert.equal(last().direct, 0)
  assert.equal(state.tasks[0].status, 'waiting_approval')
  assert.equal(state.tasks[0].attempts, 0)
})

test('外部模板缺参先追问，临时识别不读密钥，补齐后只调用一次，热更新不会复用旧地址', async (t) => {
  const { state, session, send, partial, last, tokens } = setup(t)
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"message":"已核实"}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const cap = state.capabilities.find((c) => c.id === 'order.query')!
  Object.assign(cap, {
    kind: 'http',
    method: 'GET',
    url: 'http://127.0.0.1:' + address.port + '/items/{{orderId}}',
    body: '{}',
    secret: 'cipher',
  })
  await send('查订单')
  assert.equal(session.intents[0].status, 'missing')
  assert.equal(state.tasks.length, 0)
  partial('SC20260519')
  assert.deepEqual(tokens, [])
  assert.deepEqual(hits, [])
  await send('SC20260519')
  assert.deepEqual(tokens, ['cipher'])
  assert.deepEqual(hits, ['/items/SC20260519'])
  assert.equal(last().bound, 1)
  assert.deepEqual(
    last().calls?.map((c) => [c.phase, c.outcome]),
    [
      ['binding', 'reused'],
      ['direct', 'dispatched'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(last().calls), /cipher|token|SC20260519|items|127.0.0.1/)
  assert.equal(last().direct, 1)
  assert.equal(last().reused, 0)
  const turn = send('查订单 SC20260519')
  cap.url += '/changed'
  await turn
  assert.equal(last().bound, 0)
  assert.equal(last().direct, 0)
  assert.equal(state.tasks[0].status, 'failed')
  assert.deepEqual(hits, ['/items/SC20260519'])
})

test('SQL 命名参数和显式参数映射共用意图补槽，预览不打开数据库', (t) => {
  const { state } = setup(t)
  const cap = state.capabilities.find((c) => c.id === 'order.query')!
  Object.assign(cap, { kind: 'sql', query: 'SELECT status FROM orders WHERE id = :orderId', source: 'sales' })
  const route = (text: string) => planPreview(state, 'mia', text).intent
  assert.equal(route('查订单').status, 'missing')
  assert.equal(route('查订单 SC20260519').status, 'matched')
  cap.query = 'SELECT status FROM orders WHERE id = :key'
  cap.body = '{"key":"{{ orderId }}"}'
  assert.equal(route('查订单').status, 'missing')
  assert.equal(route('查订单 SC20260519').status, 'matched')
  assert.equal(state.tasks.length, 0)
})

test('按规则关闭预测兼容旧规则，配置重启后保留，客户不可见内部计数', async (t) => {
  const env = await environment(t)
  const rule = env.store.state.rules.find((r) => r.type === 'order.query')!
  await env.admin.call('/rules', { ...rule, prefetch: 'false' }, 400)
  await env.admin.call('/rules', { ...rule, prefetch: false })
  await env.admin.call('/rules', { ...rule, name: '新名称' })
  await env.reopenWorkspace()
  const { id } = await env.guest.call('/sessions', {}, 201)
  async function dispatch(text: string) {
    await env.guest.call('/sessions/' + id + '/messages', { text })
    return env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!.caseInfo!.dispatch!
  }
  const off = await dispatch('查订单 SC20260519')
  assert.equal(off.direct, 1)
  assert.equal(off.prepared, 0)
  const other = await dispatch('查物流 SC20260519')
  assert.equal(other.reused, 1)
  await env.admin.call('/rules', { ...rule, prefetch: true })
  const on = await dispatch('查订单 SC20260519')
  assert.equal(on.reused, 1)
  assert.ok(on.calls?.every((c) => c.taskId))
  assert.equal(JSON.stringify(await env.guest.call('/state')).includes('caseInfo'), false)
  await env.reopenWorkspace()
  assert.deepEqual(
    env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!.caseInfo!.dispatch!.calls,
    on.calls,
  )
  assert.equal(
    env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!.caseInfo!.dispatch!.reused,
    1,
  )
})

test('多次临时预取记录按轮截断，切换意图后显示弃用、未命中和最终任务', async (t) => {
  const { session, state, partial, send, last } = setup(t)
  for (let rev = 1; rev <= 40; rev++) {
    const draft = partial('查订单 SC20260518')
    assert.equal(draft?.preloads?.calls.at(-1)?.revision, rev)
    assert.equal(draft?.preloads?.calls.length, Math.min(32, rev))
  }
  partial('查物流 SC404')
  partial('查物流 SC20260519')
  assert.equal(state.tasks.length, 0)
  await send('查物流 SC20260519')
  const { calls, dropped } = last()
  assert.equal(calls?.length, 32)
  assert.equal(dropped, 11)
  assert.equal(calls?.[0].revision, 12)
  assert.ok(calls?.slice(0, -3).every((c) => c.capabilityId === 'order.query' && c.outcome === 'discarded'))
  assert.deepEqual(
    calls?.slice(-3).map((c) => [c.phase, c.outcome, c.revision]),
    [
      ['partial', 'miss', 41],
      ['partial', 'reused', 42],
      ['direct', 'dispatched', 43],
    ],
  )
  assert.ok(calls?.every((c) => c.durationMs >= 0))
  assert.doesNotMatch(JSON.stringify(calls), /SC202605|SC404|西湖区|订单|物流/)
  assert.equal(session.intents.length, 1)
  assert.equal(session.intents[0].preloads, undefined)
  assert.equal(state.tasks.length, 1)
})

test('清空转写明确废弃快照，同轮多个工具分别链接自己的任务', async (t) => {
  const { session, state, partial, send, last } = setup(t)
  partial('查订单 SC20260519')
  partial('')
  assert.equal(session.intents.at(-1)?.preloads?.calls[0].outcome, 'discarded')
  const text = '查订单 SC20260518，查物流 SC20260519'
  partial(text)
  await send(text)
  const { calls } = last()
  assert.equal(last().partial, 2)
  assert.equal(calls?.length, 4)
  for (const task of state.tasks) {
    const rows: TurnCall[] | undefined = calls?.filter((c) => c.taskId === task.id)
    assert.equal(rows?.length, 2)
    assert.ok(rows?.every((c) => c.capabilityId === task.capabilityId))
  }
})

test('并发假设超过内存预算时，最早的快照被淘汰，保留诊断后安全重取', async (t) => {
  const { state, session, runtime, last, send, partial } = setup(t)
  const text = '查订单 SC20260519'
  partial(text)
  for (let i = 1; i <= 128; i++) {
    const id = 'other-' + i
    state.sessions.push({ ...session, id, intents: [], messages: [] })
    runtime.partial(id, text)
  }
  await send(text)
  assert.equal(last().partial, 0)
  assert.equal(last().calls?.[0].outcome, 'stale')
  assert.equal(last().calls?.[1].outcome, 'reused')
  assert.equal(state.tasks.length, 1)
  await runtime.send('other-128', text)
  assert.equal(state.sessions.at(-1)?.messages[0].caseInfo?.dispatch?.partial, 1)
})

test('连续假设共用原始快照，重复转写不刷新五秒有效期，确认只执行一次', async (t) => {
  const { state, send, partial, last } = setup(t)
  const query = '查订单 SC20260518'
  const lookups = countOrderLookups(state)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const first = partial(query)!
  for (let i = 0; i < 39; i++) {
    now += 100
    const current = partial(query)!.preloads!.calls.at(-1)!
    assert.equal(current.sourceRevision, 1)
  }
  assert.equal(first.preloads!.calls[0].outcome, 'prepared')
  assert.equal(lookups(), 1)
  now += 1100
  const next = partial(query)!
  assert.equal(next.preloads!.calls.at(-1)?.sourceRevision, undefined)
  assert.equal(lookups(), 2)
  const reused = partial(query)!
  assert.equal(reused.preloads!.calls.at(-1)?.sourceRevision, 41)
  assert.equal(state.tasks.length, 0)
  await send(query)
  assert.equal(last().partial, 1)
  assert.equal(last().calls?.at(-2)?.sourceRevision, 41)
  assert.equal(state.tasks.length, 1)
})

test('修改订单或撤销预测权限立即中止假设复用，恢复权限后重新预取', async (t) => {
  const { state, partial, send, last } = setup(t)
  const text = '查订单 SC20260518'
  partial(text)
  state.orders![0].status = '备货中'
  const fresh = partial(text)!
  assert.equal(fresh.preloads!.calls.at(-2)?.outcome, 'stale')
  assert.equal(fresh.preloads!.calls.at(-1)?.sourceRevision, undefined)
  state.policy.allowPredict = false
  assert.equal(partial(text)?.preview, undefined)
  state.policy.allowPredict = true
  await send(text)
  assert.equal(last().partial, 0)
  assert.equal(last().calls?.at(-2)?.phase, 'final')
})
