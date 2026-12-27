import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seed } from '../server/seed.ts'
import { planTurn } from '../server/intent.ts'
import { digest } from '../server/taskPlan.ts'
import type { Evaluation } from '../shared.ts'
import { environment } from './httpFixture.ts'

const text = '退款 SC20260518'
const mismatch = '订单操作与识别意图不一致，已阻止执行。'
const sample = { id: 'write-map', text, agentId: 'mia', expected: 'order.refund' }

test('三种订单写入分别校验授权，直接映射与固定流程节点使用同一策略', () => {
  for (const mode of ['rule', 'flow']) {
    for (const [type, input] of [
      ['order.query', '查订单 SC20260518'],
      ['logistics.query', '查物流 SC20260518'],
      ['order.cancel', '取消订单 SC20260518'],
      ['order.address', '修改地址 SC20260518 地址改为北京朝阳区建国路100号'],
      ['order.refund', text],
    ]) {
      for (const action of ['order.cancel', 'order.refund', 'order.address']) {
        const state = seed(false)
        if (mode === 'flow') {
          state.agents[0].flowId = state.flows[0].id
          state.flows[0].nodes.find((n) => n.id === 'call')!.value = action
        } else state.rules.find((r) => r.type === type)!.capabilityId = action
        const [plan] = planTurn(state, 'mia', input)
        const note = [mode, type, action].join(' ')
        assert.equal(plan.intent.type, type, note)
        assert.equal(plan.intent.status, type === action ? 'matched' : 'blocked', note)
        assert.deepEqual(
          plan.calls.map((c) => [c.id, c.approval]),
          type === action ? [[action, true]] : [],
          note,
        )
        if (type !== action) assert.equal(plan.intent.reason, mismatch, note)
      }
    }
  }
})

test('退款错绑撤单不会误报通过，在线、分支、全量、指定批次与快照一致，修复后能复测', async (t) => {
  const env = await environment(t)
  const {
    admin,
    guest,
    store: { state },
  } = env
  const original = state.rules.find((r) => r.type === sample.expected)!
  const orders = structuredClone(state.orders)
  const count = state.versions.length
  await admin.call('/rules', { ...original, capabilityId: 'order.cancel' })
  await admin.call('/evaluations', sample)
  const preview = await admin.call('/preview', { text, agentId: 'mia', evaluationId: sample.id })
  assert.equal(preview.intent.reason, mismatch)
  assert.deepEqual(preview.traces[0].calls, [])
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text })
  const s = env.store.getSession(id)!
  assert.equal(s.intents[0].status, 'blocked')
  const branch = await admin.call('/evaluations/branch', {
    sessionId: id,
    messageId: s.messages.find((m) => m.role === 'user')!.id,
    inputs: [text],
    sandbox: { tools: {} },
  })
  for (const turn of [branch.original, ...branch.branch]) assert.deepEqual(turn.jobs, [])
  const check = async (data: object, passed: boolean) => {
    const list: Evaluation[] = await admin.call('/evaluations/run', data)
    const row = list.find((r) => r.id === sample.id)!
    assert.equal(row.actual, sample.expected)
    assert.equal(row.passed, passed)
    assert.equal(row.blockedReason, passed ? undefined : mismatch)
  }
  const sandbox = { sandbox: { tools: {} } }
  for (const body of [{}, { ids: [sample.id] }, sandbox]) await check(body, false)
  await admin.call('/versions', { note: '错误映射' }, 400)
  assert.equal(state.versions.length, count)
  assert.ok(state.evaluations.filter((r) => r.id !== sample.id).every((r) => r.passed))
  assert.deepEqual(state.tasks, [])
  assert.deepEqual(state.orders, orders)
  await admin.call('/rules', original)
  await check(sandbox, true)
  assert.equal(state.evaluations.at(-1)?.blockedReason, mismatch)
  await check({}, true)
  await admin.call('/versions', { note: '修复映射' })
  assert.equal(state.versions.length, count + 1)
  assert.deepEqual(state.orders, orders)
})

test('旧误派任务即使规则、指纹和能力授权都一致，重启批准也不派发', async (t) => {
  const env = await environment(t)
  const {
    admin,
    guest,
    store: { state },
  } = env
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text })
  const task = state.tasks[0]
  assert.equal(task.status, 'waiting_approval')
  const session = env.store.getSession(id)!
  const intent = session.intents[0]
  const cap = state.capabilities.find((c) => c.id === 'order.cancel')!
  state.rules.find((r) => r.id === intent.ruleId)!.capabilityId = cap.id
  intent.capabilityId = task.capabilityId = cap.id
  task.fingerprint = digest(state, session, intent, cap)
  const before = structuredClone(state.orders)
  await env.reopenWorkspace()
  await admin.call('/tasks/' + task.id + '/approve', {})
  const after = env.store.state
  assert.equal(after.tasks[0].error, mismatch)
  assert.equal(after.tasks[0].attempts, 0)
  assert.equal(after.tasks[0].status, 'failed')
  assert.deepEqual(after.orders, before)
  assert.ok(!after.events.some((e) => e.type === 'execution.dispatched'))
})

test('自定义业务别名可显式授权退款，流程不能替换为撤单', async (t) => {
  const env = await environment(t)
  const {
    admin,
    guest,
    store: { state },
  } = env
  const alias = {
    ...state.rules.find((r) => r.type === 'order.refund')!,
    id: 'custom-return',
    type: 'returns.credit',
    keywords: ['办理返款'],
  }
  await admin.call('/rules', alias)
  const flow = structuredClone(state.flows[0])
  const node = flow.nodes.find((n) => n.id === 'call')!
  node.value = 'order.cancel'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], flowId: flow.id })
  const { id } = await guest.call('/sessions', {}, 201)
  const send = () => guest.call('/sessions/' + id + '/messages', { text: '办理返款 SC20260518' })
  await send()
  assert.equal(state.tasks.length, 0)
  node.value = 'order.refund'
  await admin.call('/flows', flow)
  await send()
  const task = state.tasks[0]
  assert.equal(task.status, 'waiting_approval')
  assert.equal(task.capabilityId, alias.capabilityId)
  await admin.call('/tasks/' + task.id + '/approve', {})
  assert.equal(task.status, 'completed')
  assert.equal(task.attempts, 1)
  assert.equal(state.orders![0].status, '已退款')
})

test('同一条路径重复执行写节点时整条拦截，重复读节点和另一分支不受影响', async (t) => {
  const {
    admin,
    store: { state },
  } = await environment(t)
  const flow = structuredClone(state.flows[0])
  const call = flow.nodes.find((n) => n.id === 'call')!
  flow.nodes.push({ ...call, id: 'copy' })
  flow.edges.find((e) => e.source === 'call')!.source = 'copy'
  flow.edges.push({ id: 'twice', source: 'call', target: 'copy' })
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], id: 'twice', flowId: flow.id })
  await admin.call('/evaluations', { ...sample, agentId: 'twice' })
  const [read] = planTurn(state, 'twice', '查订单 SC20260518')
  assert.deepEqual(
    read.calls.map((c) => c.id),
    ['order.query', 'order.query'],
  )
  const { id } = await admin.call('/sessions', { agentId: 'twice' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text })
  assert.deepEqual(state.tasks, [])
  for (const body of [{ ids: [sample.id] }, { sandbox: { tools: {} } }]) {
    const rows: Evaluation[] = await admin.call('/evaluations/run', body)
    const row = rows.find((e) => e.id === sample.id)!
    assert.equal(row.passed, false)
    assert.match(row.blockedReason!, /重复请求/)
  }
  await admin.call('/versions', { note: '同路径重复写' }, 400)
  assert.equal(state.versions.length, 1)
})

test('同笔退款的口头复述复用原审批，明确另一单独立审批，旧任务不复制造成第二次派发', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const say = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await say(text)
  const first = env.store.state.tasks[0]
  await env.reopenWorkspace()
  for (const input of ['退款刚才那个', '退款刚才那笔', text, '退款 SC20260518']) {
    await say(input)
    const s = env.store.getSession(id)!
    const user = s.messages.findLast((m) => m.role === 'user')!
    assert.equal(env.store.state.tasks.length, 1, input)
    assert.deepEqual(user.caseInfo?.continuedIntentIds, [first.intentId])
    const replay = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId: user.id,
      inputs: [input],
      sandbox: { tools: {} },
    })
    assert.deepEqual(replay.original.jobs, [])
    assert.deepEqual(replay.branch[0].jobs, [])
  }
  await say('退款 SC20260519')
  const state = env.store.state
  assert.equal(state.tasks.length, 2)
  assert.equal(state.tasks[0].input.orderId, 'SC20260519')
  await admin.call('/tasks/' + first.id + '/approve', {})
  assert.equal(state.tasks[1].status, 'completed')
  assert.equal(state.tasks[0].status, 'waiting_approval')
  assert.equal(state.events.filter((e) => e.type === 'execution.dispatched').length, 1)
})

test('补号期间的退款进度、撤销结果与另一单指代不能触发写入，正常条件撤单不受影响', async (t) => {
  const env = await environment(t)
  const {
    admin,
    guest,
    store: { state },
  } = env
  for (const [before, phrase] of [
    ['查订单 SC20260518', '退款别的那一单'],
    ['查订单 SC20260518', '另一个申请退款'],
    ['查订单 SC20260518', '其它那单退款'],
    ['', '查订单 SC20260518这单不动另外那单退款'],
    ...[
      '退款进度怎么样',
      '取消了吗',
      '退款到账时间',
      '退款什么时候到账',
      '退款申请成功了吗',
      '已经退款了',
      '已退款',
      '能退款吗',
      'refund status',
    ].map((q) => ['取消订单', 'SC20260518 ' + q]),
  ]) {
    const { id } = await guest.call('/sessions', {}, 201)
    for (const text of [before, phrase].filter(Boolean))
      await guest.call('/sessions/' + id + '/messages', { text })
    const s = env.store.getSession(id)!
    const messageId = s.messages.findLast((m) => m.role === 'user')!.id
    const branch = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [phrase],
      sandbox: { tools: {} },
    })
    for (const jobs of [
      state.tasks.filter((j) => j.sessionId === id),
      branch.original.jobs,
      branch.branch[0].jobs,
    ])
      assert.ok(
        jobs.every((j: { capabilityId: string }) =>
          ['order.query', 'knowledge.query'].includes(j.capabilityId),
        ),
        phrase,
      )
  }
  assert.ok(!state.tasks.some((j) => j.approval))
  const [actual] = planTurn(state, 'mia', '取消没发货的订单 SC20260518')
  assert.equal(actual.calls[0].id, 'order.cancel')
  assert.equal(actual.calls[0].approval, true)
})
