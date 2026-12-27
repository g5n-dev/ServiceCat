import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { orderFlowOutcome } from '../execution.ts'
import { buildTurns, problemTurn, turnStatus } from '../turns.ts'
import { planTurn } from '../server/intent.ts'
import { capabilityId, fixture, note, orderId, other } from './connectorFixture.ts'

async function sequence(t: TestContext) {
  const ctx = await fixture(t)
  const { store } = ctx.env
  const flow = structuredClone(store.state.flows[0])
  const start = flow.nodes.find((node) => node.type === 'trigger')!
  const call = flow.nodes.find((node) => node.type === 'capability')!
  flow.nodes = [
    { ...start, value: 'order.refund' },
    { ...start, id: 'other', value: '*' },
    { ...call, id: 'dynamic', value: '' },
  ]
  flow.edges = [{ id: 'fallback', source: 'other', target: 'dynamic' }]
  let source = start.id
  for (const [index, value] of ['order.query', capabilityId, 'order.query', 'logistics.query'].entries()) {
    const target = 'step' + index
    flow.nodes.push({ ...call, id: target, value, x: index * 210 })
    flow.edges.push({ id: 'path' + index, source, target })
    source = target
  }
  await ctx.admin.call('/flows', flow)
  await ctx.admin.call('/agents', { ...store.state.agents[0], flowId: flow.id })
  const user = await ctx.open()
  const startOrder = async () => {
    await user.send('我要退款')
    await user.send(orderId)
    const job = user.current()
    assert.equal(job.status, 'waiting_approval')
    const head = user.jobs().find((j) => j.id === job.dependsOn)!
    if (head.status === 'waiting_approval') await ctx.admin.call('/tasks/' + head.id + '/approve', {})
    assert.equal(head.status, 'completed')
  }
  return { ...ctx, ...user, startOrder }
}

for (const outcome of ['executed', 'not_executed'] as const) {
  test(
    '前置查询 → 退款核实 ' + outcome + ' → 取消后查，重启及多意图追问按原单回读，不重新发单',
    async (t) => {
      const { startOrder, env, session, jobs, approve, path, review, current, traffic, admin, send, guest } =
        await sequence(t)
      await startOrder()
      const task = await approve()
      const owner = () => session().intents.find((i) => i.id === task.intentId)!
      const turn = () => buildTurns(env.store.state).find((t) => t.input.id === owner().messageId)!
      const projection = () => orderFlowOutcome(jobs(), task.intentId, task.sessionId)!
      assert.equal(owner().status, 'uncertain')
      assert.equal(turnStatus(turn()), '待核实')
      assert.equal(projection().cancelled.length, 2)
      assert.ok(projection().cancelled.every((j) => j.attempts === 0))
      assert.match(session().messages.at(-1)!.text, /结果尚未确认.*后续步骤已停止/)
      await send('退款 ' + orderId + '，处理了吗？')
      assert.match(session().messages.at(-1)!.text, /尚未确认/)
      assert.equal(jobs().length, 4)
      await env.reopenWorkspace()
      await admin.call(path() + '/reconcile', { ...review(), outcome })
      const expected = outcome === 'executed' ? 'partial' : 'failed'
      assert.equal(owner().status, expected)
      assert.equal(projection().outcome, outcome)
      assert.equal(current().status, outcome === 'executed' ? 'completed' : 'failed')
      const messages = JSON.stringify(session().messages)
      const statuses = jobs().map((j) => [j.id, j.status, j.attempts])
      const approvals = env.store.state.events.filter((e) => e.type === 'execution.approved').length
      // An older saved aggregate can disagree with the individual tasks.
      owner().status = 'cancelled'
      env.store.save(true)
      await env.reopenWorkspace()
      assert.equal(owner().status, expected)
      assert.equal(turnStatus(turn()), outcome === 'executed' ? '部分完成' : '异常')
      assert.ok(problemTurn(turn()))
      assert.equal(messages, JSON.stringify(session().messages))
      assert.equal(projection().cancelled.length, 2)
      for (const j of projection().cancelled) {
        for (const action of ['retry', 'resume', 'approve'])
          await admin.call('/tasks/' + j.id + '/' + action, {}, 400)
      }
      const expectedText = outcome === 'executed' ? '已执行' : '未执行'
      for (const sentence of [
        '退款 ' + orderId + ' 处理了吗',
        'Do you know if my refund for ' + orderId + ' was processed?',
        '退款 ' + orderId + ' 是不是已经退了？',
        '退款 ' + orderId + '，进度？',
        '订单 ' + orderId + ' 的退款提交了吗',
        'Did you refund ' + orderId + '?',
        '办理返款 ' + orderId + ' 是否成功',
      ]) {
        await send(sentence)
        const message = session().messages.at(-1)!
        assert.match(
          message.text,
          new RegExp(orderId + '.*退款' + expectedText + '.*后续步骤已停止'),
          sentence,
        )
        assert.equal(message.card, undefined)
        assert.equal(session().intents.at(-1)?.inquiryIntentId, owner().id)
        assert.deepEqual(
          jobs().map((j) => [j.id, j.status, j.attempts]),
          statuses,
        )
      }
      await send('查订单 ' + other + '，退款 ' + orderId + ' 处理了吗')
      const mixed = session().messages.at(-1)!.text
      assert.match(mixed, new RegExp(other + '.*已发货'))
      assert.match(mixed, new RegExp(orderId + '.*退款' + expectedText))
      await send('查订单 ' + other)
      await send('刚才的退款怎么样了？')
      assert.match(session().messages.at(-1)!.text, new RegExp(orderId + '.*退款' + expectedText))
      await send(other + ' 退款状态')
      assert.doesNotMatch(session().messages.at(-1)!.text, /核实|SC20260518/)
      assert.equal(env.store.state.events.filter((e) => e.type === 'execution.approved').length, approvals)
      assert.equal(traffic.length, 1)
      assert.ok(!JSON.stringify(await guest.call('/state')).includes(note))
      await send('请重新申请退款 ' + orderId)
      assert.equal(jobs().filter((j) => j.orderOperation).length, outcome === 'executed' ? 1 : 2)
      if (outcome === 'not_executed') assert.equal(current().status, 'waiting_approval')
      assert.equal(traffic.length, 1)
    },
  )
}

test('核实摘要严格限制会话、意图、单号、依赖和沙盒归属，不能拼接旧订单或循环', async (t) => {
  const { startOrder, approve, jobs } = await sequence(t)
  await startOrder()
  const task = await approve()
  const [child, head] = jobs()
  const detached = { ...head, id: 'detached', dependsOn: 'unrelated' }
  const foreign = [
    { ...head, id: 'other session', sessionId: 'foreign' },
    { ...head, id: 'other operation', intentId: 'else' },
    { ...head, id: 'other order', input: { orderId: other } },
    { ...head, id: 'sandbox', sandbox: true },
    detached,
    { ...child, id: 'cycle', dependsOn: 'cycle' },
  ]
  const joined = [...foreign, ...jobs()]
  assert.deepEqual(
    orderFlowOutcome(joined, task.intentId, task.sessionId)?.cancelled.map((t) => t.id),
    [head.id, child.id],
  )
  assert.equal(
    orderFlowOutcome([...joined, { ...task, id: 'duplicate' }], task.intentId, task.sessionId),
    undefined,
  )
})

test('状态和否定跨分句不能产生新审批，预览、在线与历史分支对应同一操作', async (t) => {
  const { env, open, traffic, admin } = await fixture(t)
  for (const chain of [
    ['申请退款', '先不要重复提交了', orderId],
    ['退款', '我之前已经申请了', orderId],
    ['退款', orderId + ' 处理了吗？', orderId],
    ['refund', 'Do not submit another one', orderId],
    ['退款', '先等等', orderId],
    ['撤回我提交的退款 ' + orderId],
    ['Do not apply for another refund for ' + orderId],
    ['不要重新申请退款 ' + orderId],
    ['退款 ' + orderId + '。进度如何？'],
    ['Was my refund for ' + orderId + ' processed?'],
    ['办理返款 ' + orderId + '，有人处理了吗？'],
    ['撤回前面申请的办理返款 ' + orderId],
  ]) {
    const { send, session, id, jobs } = await open()
    for (const text of chain) {
      assert.ok(
        !planTurn(env.store.state, 'mia', text).some((p) => p.calls.some((c) => c.id === capabilityId)),
        text,
      )
      await send(text)
    }
    const m = session().messages.findLast((m) => m.role === 'user')!
    const snapshot = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId: m.id,
      inputs: [m.text],
      sandbox: { tools: {} },
    })
    for (const rows of [jobs(), snapshot.original.jobs, snapshot.branch[0].jobs])
      assert.ok(
        rows.every((j: { capabilityId: string }) => j.capabilityId !== capabilityId),
        chain.join('→'),
      )
  }
  assert.equal(traffic.length, 0)
  const { send, current, approve } = await open()
  await send('退款没成功，麻烦重新申请退款 ' + orderId)
  assert.equal(current().status, 'waiting_approval')
  await approve()
  assert.equal(traffic.length, 1)
})

test('旧审批若对应原话是状态问句或撤回，批准不触达仓库', async (t) => {
  const { env, open, traffic, admin } = await fixture(t)
  for (const text of [
    '退款 ' + orderId + ' 处理了吗',
    '撤回上次退款 ' + orderId,
    'Do not submit another refund request for ' + orderId,
  ]) {
    const { session, current, send, path } = await open()
    await send()
    session().messages[0].text = text
    env.store.save(true)
    await env.reopenWorkspace()
    await admin.call(path() + '/approve', {})
    for (let i = 0; i < 50 && current().status === 'queued'; i++) await delay(10)
    assert.equal(current().status, 'failed', text)
    assert.equal(current().attempts, 0)
  }
  assert.equal(traffic.length, 0)
})

test('同单改址问句逐项核对地址。明确纠正后只提交新地址，问句后缀不能写入订单', async (t) => {
  const { env, open, traffic, admin, cap } = await fixture(t)
  const name = 'warehouse.address'
  await admin.call('/capabilities', {
    ...cap,
    id: name,
    name: '改址',
    url: cap.url.replace('/refund', '/address'),
  })
  const agent = env.store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, name] })
  await admin.call('/rules', {
    ...env.store.state.rules.find((r) => r.type === 'order.address'),
    capabilityId: name,
  })
  const a = '上海市金星路8号',
    b = '北京市朝阳路19号'
  const { session, send, jobs } = await open()
  const change = (addr: string) => '修改收货地址为' + addr + ' ' + orderId
  await send(change(a))
  await send('不对，改成' + change(b))
  assert.deepEqual(
    jobs().map((j) => [j.input.address, j.status]),
    [
      [b, 'waiting_approval'],
      [a, 'cancelled'],
    ],
  )
  const task = jobs()[0]
  const path = '/tasks/' + task.id
  await admin.call(path + '/approve', {})
  for (let n = 0; n < 100 && task.status !== 'uncertain'; n++) await delay(20)
  assert.equal(task.status, 'uncertain')
  await send(change(a))
  assert.match(session().messages.at(-1)!.text, /未提交新的地址/)
  await admin.call(path + '/reconcile', { updatedAt: task.updatedAt, orderId, outcome: 'executed', note })
  await env.reopenWorkspace()
  await send(orderId + ' 收货地址是否修改好了？')
  assert.match(session().messages.at(-1)!.text, /人工核实.*修改收货地址已执行/)
  for (const address of [a, b]) {
    for (const text of [
      change(address) + '，处理了吗？',
      orderId + ' 的收货地址改到' + address + '了吗？',
      orderId + ' 改地址到' + address + '，改了吗？',
      orderId + ' 修改收货地址到' + address + '了吗？',
      orderId + ' 收货地址是否改到' + address + '？',
    ]) {
      await send(text)
      const answer = session().messages.at(-1)!.text
      if (address === b) assert.match(answer, /人工核实.*修改收货地址已执行/)
      else {
        assert.match(answer, /改址记录.*不一致/)
        assert.doesNotMatch(answer, /已执行/)
      }
      assert.equal(jobs().length, 2)
    }
  }
  assert.deepEqual(
    traffic.map((c) => c.body.address),
    [b],
  )
})
