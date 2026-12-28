import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { Generate } from '../models.ts'
import type { Session, State } from '../shared.ts'
import { defaultTopic } from '../topic.ts'
import { planTurn } from '../server/intent.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

const config = (roots = ['order.query', 'logistics.query']) => ({
  ...defaultTopic,
  enabled: true,
  roots,
  boundary: '边界 {topic}',
  redirect: '回到 {topic}',
})

function fixture(t: TestContext, roots?: string[]) {
  const state = seed(false)
  const agent = state.agents[0]
  agent.topic = config(roots)
  const session: Session = {
    id: 'session',
    agentId: agent.id,
    name: '本地测试',
    status: 'active',
    channel: 'voice',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  state.sessions.push(session)
  const prompts: Parameters<Generate>[0][] = []
  const searches: string[] = []
  state.models.push({
    id: 'test',
    name: 'test',
    model: 'local',
    provider: 'openai',
    kind: 'chat',
    baseUrl: 'http://127.0.0.1',
    active: true,
    hasKey: false,
    maxTokens: 64,
    timeoutMs: 5000,
    stream: true,
  })
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => assert.fail('应只执行本地能力'),
    generate: async (args) => {
      prompts.push(args)
      return { text: '本地回复', inputTokens: 1, outputTokens: 1 }
    },
    search: (text) => {
      searches.push(text)
      return []
    },
  })
  t.after(() => runtime.close())
  function flow(type: 'model' | 'reply', wait = 0) {
    agent.flowId = 'any'
    const base = { x: 0, y: 0, label: '' }
    state.flows.push({
      id: 'any',
      name: '任意触发',
      enabled: true,
      nodes: [
        { ...base, id: 'start', type: 'trigger', value: '*' },
        { ...base, id: 'pause', type: 'wait', value: String(wait) },
        { ...base, id: 'end', type, value: type === 'reply' ? '{{text}}' : 'test' },
      ],
      edges: [
        { id: '1', source: 'start', target: 'pause' },
        { id: '2', source: 'pause', target: 'end' },
      ],
    })
  }
  const send = (text: string) => runtime.send(session.id, text)
  const last = () => session.intents.at(-1)!
  const reply = () => session.messages.at(-1)!.text
  return { state, agent, session, runtime, prompts, searches, send, last, reply, flow }
}

test('首次越界及偏离连续计数，partial 和附和不提交，不预取、不检索、不请求模型', async (t) => {
  const { session, state, runtime, send, last, reply, prompts, searches } = fixture(t)
  await send('你喜欢什么颜色')
  assert.equal(reply(), '边界 订单查询、物流查询')
  assert.equal(last().topic?.drift, 1)
  await send('查订单 SC20260518')
  assert.equal(last().topic?.rootId, 'order.query')
  assert.equal(last().topic?.drift, 0)
  for (const text of ['物流 SC20260519', '物流 SC20260519 到哪了']) {
    const draft = runtime.partial(session.id, text)!
    assert.equal(draft.topic?.drift, 1)
    assert.equal(draft.preview, undefined)
  }
  await send('物流 SC20260519 到哪了')
  assert.equal(reply(), '边界 订单查询')
  assert.deepEqual(last().topic?.excluded, ['logistics.query'])
  await send('嗯')
  await send('保修多久')
  assert.equal(reply(), '回到 订单查询')
  assert.equal(last().topic?.drift, 2)
  await send('申请退款 SC20260518')
  assert.equal(last().topic?.action, 'redirect')
  assert.equal(state.tasks.length, 1)
  assert.deepEqual(searches, [])
  assert.deepEqual(prompts, [])
  await send('查订单')
  assert.equal(last().entities.orderId, 'SC20260518')
  assert.equal(last().topic?.drift, 0)
})

test('边界和引导各自轮换，回到主题只重置偏离次数，预演和临时稿不占下一条', async (t) => {
  const { state, agent, runtime, session, send, last, reply } = fixture(t, ['order.address'])
  agent.topic!.boundaryVariants = ['继续{topic}。{next}']
  agent.topic!.redirectVariants = ['先回来。{next}', '还需要办理{topic}吗？']
  await send('修改地址')
  await send('讲个故事')
  assert.equal(reply(), '边界 修改地址')
  assert.deepEqual(last().topic?.variant, { index: 1, total: 2 })
  await send('今天天气呢')
  assert.equal(reply(), '回到 修改地址')
  assert.deepEqual(last().topic?.variant, { index: 1, total: 3 })
  await send('SC20260519')
  assert.equal(last().topic?.drift, 0)

  for (const text of ['讲个故事', '讲个故事好吗']) {
    const [preview] = planTurn(state, agent.id, text, session)
    assert.equal(preview.reply, '继续修改地址。请提供新的收货地址。')
    assert.deepEqual(runtime.partial(session.id, text)?.topic?.variant, { index: 2, total: 2 })
  }
  await send('讲个故事好吗')
  assert.equal(reply(), '继续修改地址。请提供新的收货地址。')
  assert.equal(last().topic?.next, 'address')
  assert.deepEqual(last().topic?.variant, { index: 2, total: 2 })
  await send('天气如何')
  assert.equal(reply(), '先回来。请提供新的收货地址。')
  assert.deepEqual(last().topic?.variant, { index: 2, total: 3 })
  await send('最近有什么新闻')
  assert.equal(reply(), '还需要办理修改地址吗？')
  assert.equal('next' in last().topic!, false)
  assert.deepEqual(last().topic?.variant, { index: 3, total: 3 })
  await send('讲个故事')
  assert.equal(reply(), '回到 修改地址')
  assert.deepEqual(last().topic?.variant, { index: 1, total: 3 })
  assert.equal(state.tasks.length, 0)
})

test('单条话术保持旧证据，增减备选后延续已用的序号', async (t) => {
  const { agent, send, last, reply } = fixture(t, ['order.query'])
  agent.topic!.redirectAfter = 1
  await send('讲个故事')
  assert.equal(reply(), '回到 订单查询')
  assert.equal('variant' in last().topic!, false)
  agent.topic!.redirectVariants = ['第二条', '第三条']
  await send('天气如何')
  assert.equal(reply(), '第二条')
  assert.deepEqual(last().topic?.variant, { index: 2, total: 3 })
  await send('讲个故事')
  assert.equal(reply(), '第三条')
  agent.topic!.redirectVariants = ['第二条']
  await send('讲个故事')
  assert.equal(reply(), '第二条')
  assert.deepEqual(last().topic?.variant, { index: 2, total: 2 })
})

test('重试只计一次，重启后的分支从切点轮换，不受原会话后续影响', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const read = (): Promise<State> => admin.call('/state')
  const [agent] = (await read()).agents
  const topic = { ...config(['order.query']), redirectAfter: 5, boundaryVariants: ['第二条', '第三条'] }
  await admin.call('/agents', { ...agent, topic })
  const { id } = await admin.call('/sessions', { agentId: agent.id }, 201)
  const send = (id: string, clientMessageId = randomUUID()) =>
    admin.call('/sessions/' + id + '/messages', { text: '讲个故事', clientMessageId })
  const key = randomUUID()
  await send(id, key)
  assert.ok((await send(id, key)).duplicate)
  await send(id)
  await reopenWorkspace()
  const source = (await read()).sessions.find((s) => s.id === id)!
  assert.deepEqual(
    source.intents.map((i) => i.topic?.variant?.index),
    [1, 2],
  )
  const messageId = source.messages.find((m) => m.role === 'user')!.id
  const child = await admin.call('/sessions/' + id + '/fork', { messageId }, 201)
  await send(child.id)
  await send(id)
  await send(id)
  const { sessions } = await read()
  const original = sessions.find((s) => s.id === id)!
  const branch = sessions.find((s) => s.id === child.id)!
  assert.equal(branch.messages.at(-1)!.text, '第二条')
  assert.deepEqual(
    branch.intents.map((i) => i.topic?.variant?.index),
    [1, 2],
  )
  assert.deepEqual(
    original.intents.map((i) => i.topic?.variant?.index),
    [1, 2, 3, 1],
  )
})

test('高优先级先锁定，显式换题、纠正、停止均不把历史实体带给新主题', async (t) => {
  const { state, send, last, reply } = fixture(t)
  await send('查订单 SC20260518，查物流 SC20260519')
  assert.equal(last().topic?.rootId, 'logistics.query')
  assert.equal(last().topic?.action, 'filter')
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  await send('不对，改查订单 SC20260518')
  assert.equal(reply(), '边界 物流查询')
  await send('换个话题，查订单')
  assert.equal(last().status, 'missing')
  assert.equal(last().topic?.rootId, 'order.query')
  assert.equal(last().entities.orderId, undefined)
  await send('不是这个订单，应该是SC20260518')
  assert.equal(last().status, 'completed')
  assert.equal(last().entities.orderId, 'SC20260518')
  await send('停止')
  await send('查物流')
  assert.equal(last().status, 'missing')
  assert.equal(last().topic?.rootId, 'logistics.query')
  await send('换个主题')
  assert.equal(last().topic?.drift, 0)
  assert.equal(last().topic?.rootId, undefined)
  await send('查订单')
  assert.equal(last().status, 'missing')
})

test('模型和模板仅接收允许的语句，混合请求不携带其他文本或附件，转人工绕开通配流程', async (t) => {
  const { flow, state, session, runtime, send, last, prompts, searches, reply } = fixture(t)
  flow('model')
  await send('查退款 SC20260519')
  await send('你们的保修期是多久')
  assert.equal(prompts.length, 0)
  assert.equal(searches.length, 0)
  await runtime.send(session.id, '查订单 SC20260518，同时申请退款 SC20260519', [
    { name: 'secret.txt', mime: 'text/plain', url: 'data:text/plain;base64,c2VjcmV0' },
  ])
  assert.equal(last().topic?.action, 'filter')
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0].messages.slice(1), [{ role: 'user', content: '查订单 SC20260518' }])
  const end = state.flows.at(-1)!.nodes.at(-1)!
  end.type = 'reply'
  end.value = '{{text}}'
  await send('查订单 SC20260518，帮我写论文')
  assert.equal(reply(), '查订单 SC20260518')
  await send('帮我退款并转人工')
  assert.equal(session.status, 'human')
  assert.deepEqual(
    state.tasks.map((task) => task.capabilityId),
    ['human.transfer'],
  )
})

test('子树允许八层同轮依赖，选子树不能让未授权前置的子任务越序运行', (t) => {
  const { state, agent } = fixture(t, ['r1'])
  const words = Array.from({ length: 8 }, (_, n) => '测试项目' + (n + 1))
  state.rules = words.map((word, n) => ({
    ...state.rules[0],
    id: 'r' + (n + 1),
    type: 'demo.' + (n + 1),
    priority: n + 1,
    keywords: [word],
    parentId: n ? 'r' + n : undefined,
  }))
  const text = words.join('，') + ' SC20260518'
  const all = planTurn(state, agent.id, text)
  assert.equal(all.length, 8)
  for (const [i, p] of all.entries()) {
    assert.equal(p.intent.topic?.rootId, 'r1')
    assert.equal(p.intent.rank, i + 1)
    assert.equal(p.intent.parentIntentId, all[i - 1]?.intent.id)
    assert.equal(p.calls.length, 1)
  }
  agent.topic = config(['r2'])
  const blocked = planTurn(state, agent.id, text)
  assert.equal(blocked[0].intent.topic?.action, 'boundary')
  assert.ok(blocked.every((p) => p.calls.length === 0))
  const descendant = planTurn(state, agent.id, words[7] + ' SC20260518')
  assert.equal(descendant[0].intent.topic?.rootId, 'r2')
})

test('混合轮保留父审批、子审批及未发货条件，跨主题剔除不消除订单条件', async (t) => {
  const { state, send, runtime, session } = fixture(t, ['order.query'])
  state.rules.find((r) => r.id === 'order.cancel')!.parentId = 'order.query'
  state.policy.approval = 'all'
  await send('帮我查询昨天的订单，没发货就取消，同时查物流')
  const parent = state.tasks.find((task) => task.capabilityId === 'order.query')!
  const child = state.tasks.find((task) => task.capabilityId === 'order.cancel')!
  assert.equal(state.tasks.length, 2)
  assert.equal(parent.status, 'waiting_approval')
  assert.equal(child.dependsOn, parent.id)
  assert.equal(child.status, 'queued')
  assert.equal(session.intents.at(-1)!.entities.shipping_status, 'not_shipped')
  assert.throws(() => runtime.task(child.id, 'approve'), /父意图/)
  runtime.task(parent.id, 'approve')
  await tick()
  assert.equal(child.status, 'waiting_approval')
  runtime.task(child.id, 'approve')
  await tick()
  assert.equal(state.orders![0].status, '已取消')
})

test('旧会话不借用历史槽位，配置换根后不执行旧审批或延时模型请求', async (t) => {
  const { agent, send, state, last, runtime, flow, prompts } = fixture(t, ['order.cancel'])
  agent.topic = undefined
  await send('查订单 SC20260518')
  agent.topic = config(['order.cancel'])
  await send('取消订单')
  assert.equal(last().status, 'missing')
  await send('SC20260518')
  const job = state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  agent.topic = config(['logistics.query'])
  runtime.task(job.id, 'approve')
  await tick()
  assert.equal(job.status, 'failed')
  assert.equal(state.orders![0].status, '未发货')
  flow('model', 20)
  const pending = send('查物流 SC20260519')
  agent.topic = config(['order.query'])
  await pending
  assert.equal(last().status, 'blocked')
  assert.equal(prompts.length, 0)
})

test('配置校验、关联保护、旧客户端更新、快照重启与显式停用', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const read = (): Promise<State> => admin.call('/state')
  const {
    agents: [agent],
    rules,
  } = await read()
  const topic = config(['order.query'])
  const rule = rules.find((r) => r.id === 'order.query')!
  await admin.call('/rules', { ...rules.find((r) => r.id === 'order.cancel'), parentId: rule.id })
  for (const invalid of [
    { roots: [] },
    { roots: ['missing'] },
    { roots: [rule.id, rule.id] },
    { roots: [rule.id, 'order.cancel'] },
    { redirectAfter: 0 },
    { redirectAfter: 11 },
    { redirectAfter: 1.2 },
    { boundary: ' ' },
    { redirect: 'a'.repeat(501) },
  ])
    await admin.call('/agents', { ...agent, topic: { ...topic, ...invalid } }, 400)
  await admin.call('/agents', { ...agent, topic })
  await admin.call('/agents', { ...agent, name: '新名称' })
  assert.deepEqual((await read()).agents[0].topic, topic)
  await admin.call('/rules', { ...rule, enabled: false }, 400)
  await admin.call('/rules/' + rule.id, undefined, 400, 'DELETE')
  const { id } = await guest.call('/sessions', { channel: 'chat' }, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('查订单 SC20260518')
  await send('查物流')
  await reopenWorkspace()
  await send('运费多少')
  const session = (await read()).sessions.find((s) => s.id === id)!
  assert.equal(session.messages.at(-1)!.text, '回到 订单查询')
  assert.equal(session.intents.at(-1)!.topic?.drift, 2)
  await admin.call('/agents', { ...agent, topic: { ...topic, enabled: false } })
  await send('查物流 SC20260519')
  assert.equal((await read()).tasks[0].capabilityId, 'logistics.query')
})

test('引导模板只带回本主题的待补项，连续偏离保留问题，补齐或换题后清除', async (t) => {
  const { agent, send, reply, last, state } = fixture(t, ['order.address', 'order.query'])
  Object.assign(agent.topic!, { boundary: '{topic}。{next}', redirect: '回来。{next}' })
  await send('修改地址')
  await send('讲个故事')
  assert.equal(reply(), '修改地址。请提供订单号。')
  await send('今天天气呢')
  assert.equal(reply(), '回来。请提供订单号。')
  await send('SC20260519')
  assert.equal(last().topic?.drift, 0)
  await send('讲个故事')
  assert.equal(reply(), '修改地址。请提供新的收货地址。')
  assert.equal(last().topic?.next, 'address')
  await send('天气如何')
  assert.equal(reply(), '回来。请提供新的收货地址。')
  assert.equal(state.tasks.length, 0)
  await send('换个话题')
  assert.equal(last().topic?.next, 'general')
  await send('查订单 SC20260518')
  await send('讲个故事')
  assert.equal(reply(), '订单查询。请告诉我您想办理什么业务。')
})

test('等待互斥意图先澄清，不泄露单号，明确选择后回归主题', async (t) => {
  const { agent, send, reply, state, last } = fixture(t, ['order.query'])
  state.rules.find((r) => r.type === 'logistics.query')!.parentId = 'order.query'
  Object.assign(agent.topic!, { boundary: '{topic}。{next}' })
  await send('查订单还是查物流 SC20260519')
  await send('讲个故事')
  assert.equal(reply(), '订单查询。请明确您想先办理哪一项业务。')
  assert.equal(last().topic?.next, 'choice')
  assert.equal(state.tasks.length, 0)
  await send('只查订单 SC20260519')
  assert.equal(last().topic?.drift, 0)
  assert.deepEqual(
    state.tasks.map((j) => j.capabilityId),
    ['order.query'],
  )
})

test('仅一个候选属于当前主题，过滤其他候选也不能替用户选择或提前查询', async (t) => {
  const { runtime, session, state, send, last } = fixture(t, ['logistics.query'])
  const text = '查物流还是取消 SC20260519'
  const draft = runtime.partial(session.id, text)!
  assert.equal(draft.preview, undefined)
  assert.equal(draft.preloads, undefined)
  await send(text)
  assert.equal(last().topic?.action, 'filter')
  assert.deepEqual(last().disambiguation, { reason: 'choice', candidates: ['logistics.query'] })
  assert.deepEqual(last().entities, {})
  assert.equal(last().status, 'missing')
  assert.equal(state.tasks.length, 0)
  await send('只查物流 SC20260519')
  assert.deepEqual(
    state.tasks.map((job) => [job.capabilityId, job.input.orderId]),
    [['logistics.query', 'SC20260519']],
  )
  assert.equal(
    session.intents.some((i) => i.status === 'missing'),
    false,
  )
})

test('撤回的 ASR 草稿不换题、不截断待补信息，也不消耗偏离计数和两组话术', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const [agent] = env.store.state.agents
  const topic = {
    ...config(),
    boundary: '边界一。{next}',
    boundaryVariants: ['边界二。{next}'],
    redirect: '引导一。{next}',
    redirectVariants: ['引导二。{next}'],
  }
  await call('/agents', { ...agent, topic })
  const { id } = await call('/sessions', { agentId: agent.id, channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const session = () => env.store.getSession(id)!
  const partial = (text: string) => call(path + '/partial', { text })
  const send = (text: string) => call(path + '/messages', { text })
  await send('查订单')
  const switching = await partial('换个话题，查物流')
  assert.equal(switching.intent.topic.rootId, 'logistics.query')
  await partial('')
  assert.equal(session().intents.at(-1)?.status, 'cancelled')
  assert.equal(session().intents.at(-1)?.messageId, undefined)
  const preview = await partial('讲个故事')
  assert.equal(preview.intent.topic.rootId, 'order.query')
  assert.equal(preview.intent.topic.next, 'orderId')
  await partial('')
  await env.reopenWorkspace()
  await send('讲个故事')
  assert.equal(session().messages.at(-1)?.text, '边界一。请提供订单号。')
  const first = session().intents.at(-1)!
  assert.equal(first.topic?.drift, 1)
  assert.deepEqual(first.topic?.variant, { index: 1, total: 2 })
  await partial('天气如何')
  await call(path + '/partial', { text: '天气如何', recognition: { confidence: 0.1 } })
  await send('天气如何')
  assert.equal(session().messages.at(-1)?.text, '引导一。请提供订单号。')
  assert.equal(session().intents.at(-1)?.topic?.drift, 2)
  assert.deepEqual(session().intents.at(-1)?.topic?.variant, { index: 1, total: 2 })
  await send('推荐一首歌')
  assert.equal(session().messages.at(-1)?.text, '引导二。请提供订单号。')
  assert.equal(session().intents.at(-1)?.topic?.drift, 3)
  await send('SC20260519')
  await send('天气如何')
  assert.equal(session().intents.at(-1)?.topic?.drift, 1)
  assert.deepEqual(session().intents.at(-1)?.topic?.variant, { index: 2, total: 2 })
})

test('撤回的 ASR 草稿不遮挡当前待补变更，英文 no 仍能撤回变更', async (t) => {
  const { session, runtime, send, last, state } = fixture(t, ['order.cancel', 'order.query'])
  await send('取消订单')
  const pending = last()
  assert.equal(pending.status, 'missing')
  runtime.partial(session.id, '讲个故事')
  runtime.partial(session.id, '')
  await send('no')
  assert.equal(pending.status, 'cancelled')
  await send('SC20260518')
  assert.equal(
    state.tasks.some((j) => j.capabilityId === 'order.cancel'),
    false,
  )
})

test('纠正已被拦截的插问，不能越过当前主题另外发起审批', async (t) => {
  const { state, send, last } = fixture(t, ['order.query', 'logistics.query', 'order.cancel'])
  await send('查订单 SC20260518')
  await send('你好吗')
  assert.equal(last().status, 'blocked')
  await send('不对，我的意思是取消订单 SC20260519')
  assert.equal(last().topic?.rootId, 'order.query')
  assert.equal(last().status, 'blocked')
  assert.equal(state.tasks.length, 1)
})
