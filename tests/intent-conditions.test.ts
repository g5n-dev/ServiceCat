import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { conditionError } from '../flowRules.ts'
import { simulate } from '../server/explorationChecks.ts'
import { planPreview, planTurn } from '../server/intent.ts'
import { orderCondition, unsupportedCondition } from '../server/orderCondition.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

const a = 'SC20260518',
  b = 'SC20260519'
type Env = Awaited<ReturnType<typeof environment>>
async function open(env: Env) {
  const { id } = await env.guest.call('/sessions', { channel: 'chat' }, 201)
  const session = () => env.store.getSession(id)!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id).reverse()
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const approve = async () => {
    const job = jobs().find((j) => j.status === 'waiting_approval')!
    assert.ok(job)
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    return jobs().find((j) => j.id === job.id)!
  }
  const replay = async () => {
    const { text, id: messageId } = session().messages.findLast((m) => m.role === 'user')!
    const snapshot = structuredClone(env.store.state.orders)
    const before = structuredClone(jobs())
    const result = await env.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(jobs(), before)
    assert.deepEqual(env.store.state.orders, snapshot)
    assert.deepEqual(result.original, result.branch[0])
    return result.original
  }
  return { send, jobs, approve, session, replay }
}

test('条件解析区分客户声明与订单状态，中英文否定不被已发货包含', () => {
  const state = seed(false)
  for (const [condition, phrases] of [
    [
      'shipped',
      [
        '如果已经发货才退款',
        '发货了再退款',
        '如果寄出了就退款',
        'refund only if shipped',
        'refund if it has already shipped',
      ],
    ],
    [
      'not_shipped',
      [
        '若还没发就退款',
        '还没寄出去，退款',
        '如果尚未出库请退款',
        'refund only if not yet shipped',
        "refund if it hasn't been shipped",
        'refund if unshipped',
      ],
    ],
  ] as const) {
    assert.ok(!conditionError('shipping_status=' + condition, state.rules))
    for (const phrase of phrases) {
      const text = phrase + ' ' + a
      assert.equal(orderCondition(text), condition, text)
      const [plan] = planTurn(state, 'mia', text)
      assert.equal(plan.intent.entities.shipping_status, condition, text)
      assert.deepEqual(
        plan.calls.map((c) => c.id),
        ['order.refund'],
        text,
      )
    }
  }
  assert.equal(orderCondition('我主要是想退款'), undefined)
  assert.ok(conditionError('shipping_status=sent', state.rules))
})

test('费用、超时、复合、例外、待确认不降级为单条件或无条件，独立查单仍返回', async (t) => {
  const env = await environment(t)
  for (const text of [
    '如果总价超过500元才退款',
    '三天后退款',
    '未发货三天后才退款',
    '确认费用后退款',
    '先给我报价再退款',
    '报价超过500元就退款',
    '除非发货了否则取消订单',
    '如果没发货且商品是蓝色就退款',
    '如果免手续费就退款',
    '没发货并且今天能到账才退款',
    '物流延误就退款',
    '如果没发货，发货了再退款',
    '申请退款，等我确认后再办',
    'refund if the price is over 500',
    'refund if shipped and free',
    'refund unless already shipped',
  ]) {
    const current = await open(env)
    const request = text + ' ' + a
    const plans = planTurn(env.store.state, 'mia', request)
    assert.ok(
      plans.some((p) => p.intent.reason === unsupportedCondition),
      request,
    )
    await current.send(request)
    assert.ok(!current.jobs().some((j) => j.approval), request)
    const replay = await current.replay()
    assert.match(replay.reply, /无法核实/, request)
  }
  const mixed = await open(env)
  await mixed.send('查订单 ' + a + '，等我确认后再取消')
  assert.deepEqual(
    mixed.jobs().map((j) => [j.capabilityId, j.status]),
    [['order.query', 'completed']],
  )
  assert.match(mixed.session().messages.at(-1)!.text, /无法核实/)
  assert.equal(env.store.state.orders![0].status, '未发货')
})

test('发货条件贯穿 DSL、补号、重启、模拟预检和真实审批，执行时重新读订单', async (t) => {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  flow.nodes.find((n) => n.id === 'if')!.value = 'shipping_status=shipped'
  flow.nodes.push({ ...flow.nodes.find((n) => n.id === 'reply')!, id: 'other', value: '请明确发货条件。' })
  flow.edges.find((e) => e.id === 'e3')!.target = 'other'
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  for (const [text, branch] of [
    ['如果发货了才退款 ' + a, 'yes'],
    ['如果没发货才退款 ' + b, 'no'],
    ['退款 ' + b, 'no'],
  ]) {
    const preview: ReturnType<typeof planPreview> = await env.admin.call('/preview', { text, agentId: 'mia' })
    assert.equal(preview.traces[0].conditions[0].branch, branch)
    assert.equal(preview.traces[0].calls.length, branch === 'yes' ? 1 : 0)
  }
  for (const id of [a, b]) {
    const current = await open(env)
    await current.send('如果已经发货才申请退款')
    assert.equal(current.jobs().length, 0)
    await env.reopenWorkspace()
    await current.send('退款 ' + id)
    const [job] = current.jobs()
    assert.equal(job.input.shipping_status, 'shipped')
    const copy = await current.replay()
    assert.equal(copy.intents[0].shipping_status, 'shipped')
    assert.equal(copy.intents[0].orderId, id)
    assert.equal(
      simulate(env.store.state, job).checks.find((c) => c.kind === 'order')?.status,
      id === a ? 'blocked' : 'pass',
    )
    await env.reopenWorkspace()
    const completed = await current.approve()
    assert.equal(completed.status, id === a ? 'failed' : 'completed')
    if (id === a) assert.match(completed.error!, /未执行条件操作/)
  }
  assert.deepEqual(
    env.store.state.orders!.map((o) => o.status),
    ['未发货', '已退款'],
  )
})

test('提交与批准之间状态改变时阻止退款，已取消和退款态都不等于未发货', async (t) => {
  const env = await environment(t)
  const first = await open(env),
    second = await open(env)
  await first.send('未发货才退款 ' + a)
  assert.equal(simulate(env.store.state, first.jobs()[0]).checks.at(-1)!.status, 'pass')
  await second.send('取消订单 ' + a)
  assert.equal((await second.approve()).status, 'completed')
  assert.equal(simulate(env.store.state, first.jobs()[0]).checks.at(-1)!.status, 'blocked')
  const denied = await first.approve()
  assert.equal(denied.status, 'failed')
  assert.match(denied.error!, /未执行条件操作/)
  assert.equal(env.store.state.orders![0].status, '已取消')
})

test('旧任务缩短了原话、补号任务丢失条件或条件不一致，重启后批准仍零次执行', async (t) => {
  const env = await environment(t)
  for (const variant of ['truncated', 'lost-origin', 'stale-entity', 'unknown']) {
    const current = await open(env)
    if (variant === 'lost-origin') {
      await current.send('如果已发货才退款')
      await current.send(a)
    } else await current.send('如果已发货才退款 ' + a)
    const [job] = current.jobs()
    const session = current.session()
    if (variant === 'unknown')
      session.messages.find((m) => m.role === 'user')!.text = '如果免手续费才退款 ' + a
    if (variant !== 'lost-origin') job.input.text = '退款 ' + a
    delete job.input.shipping_status
    if (variant !== 'stale-entity')
      for (const intent of session.intents) delete intent.entities.shipping_status
    await env.reopenWorkspace()
    const denied = await current.approve()
    assert.deepEqual([denied.status, denied.attempts], ['failed', 0], variant)
    assert.match(denied.error!, /条件/)
    assert.equal(env.store.state.orders![0].status, '未发货')
  }
})

test('外部退款不能验证发货状态时不发请求，普通已批操作仍可访问隔离回环服务', async (t) => {
  const env = await environment(t)
  let hits = 0
  const server = createServer((_req, res) => {
    hits++
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end('{"orderId":"SC20260518","operation":"order.refund","status":"refunded"}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const id = 'warehouse.refund'
  await env.admin.call('/capabilities', {
    id,
    name: '本机模拟退款',
    kind: 'http',
    risk: 'high',
    description: '',
    enabled: true,
    timeoutMs: 3000,
    method: 'POST',
    url: 'http://127.0.0.1:' + addr.port + '/refund',
  })
  const agent = env.store.state.agents[0]
  await env.admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, id] })
  await env.admin.call('/rules', {
    ...env.store.state.rules.find((r) => r.type === 'order.refund'),
    capabilityId: id,
  })
  const current = await open(env)
  await current.send('如果已发货才退款 ' + b)
  assert.equal(current.jobs().length, 0)
  assert.match(current.session().messages.at(-1)!.text, /连接器无法核实/)
  assert.equal(hits, 0)
  const slot = await open(env)
  await slot.send('如果没发货才退款')
  await slot.send('退款 ' + a)
  assert.equal(slot.jobs().length, 0)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await env.admin.call('/rules', {
    ...base,
    id: 'credit',
    name: '仓库返款',
    type: 'warehouse.credit',
    keywords: ['办理返款'],
  })
  for (const phrase of ['三天后再办理返款', '如果报价超过500元才办理返款', '如果没发货才办理返款']) {
    const alias = await open(env)
    await alias.send(phrase + ' ' + a)
    assert.equal(alias.jobs().length, 0, phrase)
    await alias.replay()
  }
  const normal = await open(env)
  await normal.send('退款 ' + a)
  const job = await normal.approve()
  for (let i = 0; i < 300 && ['running', 'queued'].includes(job.status); i++) await delay(10)
  assert.equal(job.status, 'completed')
  assert.equal(hits, 1)
})

test('条件不满足后再提同一笔退款只回读失败回执，明确新条件可重新计划', async (t) => {
  const env = await environment(t)
  const current = await open(env)
  await current.send('如果未发货才退款 ' + b)
  assert.equal((await current.approve()).status, 'failed')
  await env.reopenWorkspace()
  for (const phrase of ['退款刚才那笔', '退款 ' + b, '退款', '查订单 ' + a + '，退款 ' + b]) {
    await current.send(phrase)
    assert.equal(current.jobs().filter((j) => j.capabilityId === 'order.refund').length, 1, phrase)
    assert.match(current.session().messages.at(-1)!.text, /未执行条件操作/)
  }
  assert.equal(env.store.state.orders![1].status, '已发货')
  await current.send('如果已发货才退款 ' + b)
  assert.equal(current.jobs().at(-1)!.input.shipping_status, 'shipped')
  assert.equal((await current.approve()).status, 'completed')
})

test('条件改址区分末尾单号与门牌，旧数据污染不能直接写入', async (t) => {
  const env = await environment(t)
  const address = '上海市徐汇区金星路8号'
  for (const legacy of [true, false]) {
    const current = await open(env)
    const text = '如果未发货请修改收货地址为' + address + ' ' + a
    await current.send(text)
    const [job] = current.jobs()
    assert.equal(job.input.address, address)
    assert.equal(job.input.shipping_status, 'not_shipped')
    assert.equal(job.input.text, text)
    if (legacy) {
      job.input.address = current.session().intents[0].entities.address = address + ' ' + a
      await env.reopenWorkspace()
    }
    const result = await current.approve()
    assert.equal(result.status, legacy ? 'failed' : 'completed')
    assert.equal(result.attempts, legacy ? 0 : 1)
    assert.equal(env.store.state.orders![0].address, legacy ? '上海市徐汇区' : address)
  }
})

test('省略条件也走原 DSL 分支，先查再退不与直接退款并存', async (t) => {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  const call = flow.nodes.find((n) => n.id === 'call')!
  flow.nodes.find((n) => n.id === 'if')!.value = 'shipping_status=not_shipped'
  flow.nodes.push({ ...call, id: 'lookup', label: '先查状态', value: 'order.query' })
  flow.edges.find((e) => e.id === 'e4')!.target = 'lookup'
  flow.edges.push({ id: 'e6', source: 'lookup', target: 'call' })
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const current = await open(env)
  await current.send('未发货才退款 ' + b)
  assert.equal((await current.approve()).capabilityId, 'order.query')
  await env.reopenWorkspace()
  for (const phrase of ['退款刚才那笔', '退款 ' + b, '查订单 ' + a + '，退款 ' + b]) {
    await current.send(phrase)
    const copy = await current.replay()
    assert.equal(
      copy.intents.find((i: { type: string }) => i.type === 'order.refund').shipping_status,
      'not_shipped',
    )
    assert.ok(copy.jobs.every((j: { capabilityId: string }) => j.capabilityId === 'order.query'))
    assert.equal(current.jobs().filter((j) => j.capabilityId === 'order.refund').length, 1, phrase)
    assert.equal(current.jobs().filter((j) => j.input.orderId === b).length, 2)
  }
  assert.equal((await current.approve()).status, 'failed')
  await current.send('退款 ' + b)
  assert.equal(current.jobs().length, 3)
  assert.match(current.session().messages.at(-1)!.text, /不满足发货条件/)
  assert.equal(env.store.state.orders![1].status, '已发货')
})
