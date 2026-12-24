import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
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

test('正式文本和语音走同一任务链，临时结果仅能复用一次，指标不复制私密参数', async (t) => {
  const { state, session, plans, partial, send, last } = setup(t)
  const text = '查订单 SC20260519'
  partial(text)
  assert.equal(state.tasks.length, 0)
  await send(text)
  assert.deepEqual(last(), { direct: 1, prepared: 1, reused: 1, partial: 1, bound: 0, planMs: last().planMs })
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
  assert.equal(JSON.stringify(await env.guest.call('/state')).includes('caseInfo'), false)
  await env.reopenWorkspace()
  assert.equal(
    env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!.caseInfo!.dispatch!.reused,
    1,
  )
})
