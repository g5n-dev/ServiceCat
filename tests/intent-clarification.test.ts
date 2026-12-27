import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { isOrderWrite } from '../server/orderWritePolicy.ts'
import { environment } from './httpFixture.ts'

const before = 'SC20260518',
  sent = 'SC20260519'
const refund = '退款 ' + sent
type Env = Awaited<ReturnType<typeof environment>>

async function start(env: Env) {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const reply = () => session().messages.at(-1)!.text
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id).reverse()
  const writes = () => jobs().filter((j) => isOrderWrite(j.capabilityId))
  const approve = (task: string, status = 200) => env.admin.call('/tasks/' + task + '/approve', {}, status)
  const send = async (...texts: string[]) => {
    for (const text of texts) await env.guest.call('/sessions/' + id + '/messages', { text })
  }
  async function replay(expected: string[]) {
    const { id: messageId, text } = user()
    const prior = structuredClone({ jobs: jobs(), orders: env.store.state.orders })
    const sample = prepareEvaluations(env.store.state)({
      id: 'clarify',
      text,
      expected: 'unknown',
      agentId: session().agentId,
      origin: { kind: 'turn', sessionId: id, messageId },
    })
    assert.equal(sample.contextError, undefined)
    const plans = sample.plan()
    assert.deepEqual(
      plans.flatMap((p) => p.calls.map((c) => c.id)),
      expected,
      text,
    )
    const { original, branch } = await env.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    assert.equal(original.reply, reply())
    assert.deepEqual(
      original.jobs.map((j: { capabilityId: string }) => j.capabilityId),
      expected,
    )
    assert.deepEqual({ jobs: jobs(), orders: env.store.state.orders }, prior)
    return plans
  }
  return { send, jobs, writes, approve, replay, user, reply }
}

test('补充限制撤销旧审批，重启、插问、重复动词及重新报号均不授权无条件操作', async (t) => {
  const env = await environment(t)
  for (const fragment of [
    '仅限未发货',
    '必须免费',
    '不能有手续费',
    '先别执行',
    'No fees please',
    '如需手续费就不退了',
    '能不能先不处理？',
    '请先告诉我费用好吗',
    '仅限未发货可以吗？',
  ]) {
    const c = await start(env)
    await c.send(refund, fragment)
    const [old] = c.writes()
    assert.equal(old.status, 'cancelled', fragment)
    assert.equal(old.attempts, 0)
    assert.equal(c.user().caseInfo?.orderClarification?.kind, 'condition')
    assert.match(c.reply(), /撤回.*条件/)
    await c.replay([])
    if (fragment === '仅限未发货') await env.reopenWorkspace()
    await c.approve(old.id, 400)
    await c.send('好的', '查订单 ' + sent, '退款', refund, refund)
    assert.equal(c.writes().length, 1)
    assert.match(c.reply(), /条件.*订单号/)
    await c.replay([])
    assert.equal(env.store.state.orders?.find((o) => o.id === sent)?.status, '已发货')
  }
})

test('待补号时单说限制不能由连续复述消除，明确重述可生成有条件的全新审批', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send('退款', '没有手续费才退', '退款', '退款', sent)
  assert.deepEqual(c.writes(), [])
  await c.send('营业时间', '退款 ' + sent)
  await c.replay([])
  await c.send('只有未发货才退款 ' + sent)
  const [job] = c.writes()
  assert.equal(job.input.shipping_status, 'not_shipped')
  assert.equal(job.status, 'waiting_approval')
  await c.replay(['order.refund'])
  await c.approve(job.id)
  assert.equal(c.writes()[0].status, 'failed')
  assert.equal(env.store.state.orders?.find((o) => o.id === sent)?.status, '已发货')
})

test('撤回后客户重新明确条件再补号，只有新条件下的任务能被批准', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund, '如果未发货的话', '只有已发货才退款')
  await env.reopenWorkspace()
  await c.send(sent)
  const [old, changed] = c.writes()
  assert.equal(old.status, 'cancelled')
  assert.equal(old.attempts, 0)
  assert.equal(changed.input.orderId, sent)
  assert.equal(changed.input.shipping_status, 'shipped')
  const plans = await c.replay(['order.refund'])
  assert.equal(plans[0].intent.entities.shipping_status, 'shipped')
  await c.send(refund)
  assert.deepEqual(
    c.writes().map((j) => j.id),
    [old.id, changed.id],
  )
  await c.approve(changed.id)
  assert.equal(c.writes()[1].status, 'completed')
  assert.deepEqual(
    env.store.state.orders?.map((o) => o.status),
    ['未发货', '已退款'],
  )
})

test('单笔限制保留独立查单和点名的另一笔变更，插问提到的订单不会成为新目标', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund, '仅限未发货', '查订单 ' + before + '，退款 ' + sent)
  await c.replay(['order.query'])
  assert.ok(c.reply().includes(before))
  assert.match(c.reply(), /完整条件/)
  await c.send('查订单 ' + before, '没发货才退款')
  await c.replay([])
  await c.send('退款 ' + before)
  await c.replay(['order.refund'])
  assert.deepEqual(
    c.writes().map((j) => [j.input.orderId, j.status]),
    [
      [sent, 'cancelled'],
      [before, 'waiting_approval'],
    ],
  )
})

test('指代不清的撤回先确认，错误单号与失效引用不能新建、改派或撤错申请', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund, '撤回上一笔退款')
  assert.match(c.reply(), /撤回.*订单号/)
  await c.replay([])
  await c.send(before)
  assert.match(c.reply(), /没有匹配/)
  assert.equal(c.writes().length, 1)
  assert.equal(c.writes()[0].status, 'waiting_approval')
  await c.replay([])
  await env.reopenWorkspace()
  await c.send(sent)
  assert.match(c.reply(), /已撤回.*SC20260519/)
  assert.equal(c.writes()[0].status, 'cancelled')
  await c.replay([])
})

test('多笔审批中“上一笔”不默认指最新任务。按客户回答的单号撤回，保留其余业务', async (t) => {
  const env = await environment(t)
  for (const answer of [sent, '退款 ' + sent]) {
    const c = await start(env)
    await c.send(refund, '退款 ' + before, '上一笔', '不要退款')
    assert.ok(c.writes().every((j) => j.status === 'waiting_approval'))
    await c.send(answer)
    assert.deepEqual(
      c.writes().map((j) => [j.input.orderId, j.status]),
      [
        [sent, 'cancelled'],
        [before, 'waiting_approval'],
      ],
    )
    await c.replay([])
  }
  const c = await start(env)
  await c.send(refund, '上一笔', '如果没发货才退款')
  assert.deepEqual(
    c.writes().map((j) => [j.status, j.attempts]),
    [['cancelled', 0]],
  )
  assert.match(c.reply(), /条件/)
  await c.replay([])
})

test('同一笔退款的条件不能靠切换业务名移除，其他订单和独立撤回仍按规则定位', async (t) => {
  const env = await environment(t)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await env.admin.call('/rules', {
    ...base,
    id: 'custom-payback',
    type: 'order.payback',
    keywords: ['原路返款'],
    name: '原路返款',
  })
  const alias = '原路返款 ' + sent
  for (const [first, next] of [
    [refund, alias],
    [alias, refund],
  ]) {
    const limited = await start(env)
    await limited.send(first, '仅限未发货', next)
    assert.deepEqual(
      limited.writes().map((j) => j.status),
      ['cancelled'],
    )
    await limited.replay([])
    const amended = await start(env)
    await amended.send(first, '只有未发货才' + next)
    assert.deepEqual(
      amended.writes().map((j) => j.status),
      ['cancelled', 'waiting_approval'],
    )
    assert.equal(amended.writes()[1].input.shipping_status, 'not_shipped')
    await amended.replay(['order.refund'])
    const pending = await start(env)
    await pending.send('只有未发货才' + first, next)
    assert.equal(pending.writes().length, 1)
    assert.equal(pending.writes()[0].input.shipping_status, 'not_shipped')
    await pending.replay([])
    await pending.send('原路返款 ' + before)
    assert.equal(pending.writes()[1].input.orderId, before)
  }
})

test('先查后退的别名按实际变更节点识别限制，查询已批准或重启也不遗漏旧授权', async (t) => {
  const env = await environment(t)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await env.admin.call('/rules', {
    ...base,
    id: 'alias-chain',
    type: 'order.payback',
    keywords: ['原路返款'],
    name: '原路返款',
  })
  const flow = structuredClone(env.store.state.flows[0])
  const [trigger, , approval, call, reply] = flow.nodes
  flow.nodes = [
    trigger,
    approval,
    { ...call, id: 'lookup', value: 'order.query' },
    { ...call, value: 'order.refund' },
    reply,
  ]
  flow.edges = flow.nodes
    .slice(1)
    .map((n, k) => ({ id: 'edge-' + k, source: flow.nodes[k].id, target: n.id }))
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const alias = '原路返款 ' + sent
  for (const [first, next] of [
    [alias, refund],
    [refund, alias],
  ]) {
    const separate = await start(env)
    await separate.send(first, '仅限未发货')
    assert.ok(separate.jobs().every((j) => j.status === 'cancelled'))
    await env.reopenWorkspace()
    await separate.send(next)
    assert.equal(separate.jobs().length, 2)
    assert.match(separate.reply(), /条件/)
    await separate.replay([])
    const qualified = await start(env)
    await qualified.send(first)
    await qualified.approve(qualified.jobs()[0].id)
    await qualified.send('如果没发货才' + next)
    assert.deepEqual(
      qualified.jobs().map((j) => j.status),
      ['completed', 'cancelled', 'waiting_approval', 'waiting_approval'],
    )
    await qualified.replay(['order.query', 'order.refund'])
    const [old, changed] = qualified.writes()
    assert.equal(old.attempts, 0)
    assert.equal(changed.input.shipping_status, 'not_shipped')
    await qualified.approve(old.id, 400)
    await qualified.approve(qualified.jobs()[2].id)
    await qualified.approve(changed.id)
    assert.equal(qualified.writes()[1].status, 'failed')
    assert.equal(env.store.state.orders?.find((o) => o.id === sent)?.status, '已发货')
  }
})

test('澄清中的继续不代表撤回，明确作废不会打开新的变更槽位', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund, '撤回上一笔退款', '继续' + refund)
  assert.equal(c.writes()[0].status, 'waiting_approval')
  assert.match(c.reply(), /保留还是撤回/)
  await c.replay([])
  const other = await start(env)
  await other.send(refund, '刚才的申请作废', before)
  assert.deepEqual(
    other.writes().map((j) => j.status),
    ['cancelled'],
  )
  await other.replay(['order.query'])
})

test('共用退款步骤的不同别名不能相互撤回，无同名申请时明确告知保留其他请求', async (t) => {
  const env = await environment(t)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await env.admin.call('/rules', {
    ...base,
    id: 'alias-payback',
    type: 'order.payback',
    keywords: ['原路返款'],
    name: '原路返款',
  })
  const c = await start(env)
  await c.send(refund, '不要原路返款 ' + sent)
  assert.match(c.reply(), /没有匹配.*其他任务保持不变/)
  assert.equal(c.writes()[0].status, 'waiting_approval')
  await c.replay([])
  await c.send('原路返款 ' + sent, '不要原路返款 ' + sent, '不要原路返款 ' + sent)
  assert.deepEqual(
    c.writes().map((j) => j.status),
    ['waiting_approval', 'cancelled'],
  )
  assert.match(c.reply(), /没有匹配.*其他任务保持不变/)
  await c.replay([])
})
