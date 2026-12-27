import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Intent, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

async function conversation(t: TestContext) {
  const env = await environment(t)
  const { guest, admin, reopenWorkspace } = env
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  const state = (): Promise<State> => admin.call('/state')
  const session = () => env.store.getSession(id)!
  return { send, state, session, admin, reopenWorkspace }
}

test('中文撤回锁定动作和单号，重复拒绝及重启后旧审批也不能重办', async (t) => {
  const { send, state, admin, reopenWorkspace } = await conversation(t)
  await send('取消订单 SC20260518')
  await send('取消订单 SC20260519')
  await send('申请退款 SC20260518')
  const before = await state()
  const target = before.tasks.find(
    (j) => j.capabilityId === 'order.cancel' && j.input.orderId === 'SC20260518',
  )!
  assert.equal(before.tasks.length, 3)
  assert.ok(before.tasks.every((j) => j.status === 'waiting_approval'))
  const refusal = '不要取消订单 SC20260518'
  await admin.call('/sessions/' + before.sessions[0].id + '/partial', { text: refusal })
  assert.ok((await state()).tasks.every((j) => j.status === 'waiting_approval'))
  await send(refusal)
  await send(refusal)
  await reopenWorkspace()
  const after = await state()
  assert.equal(after.tasks.length, 3)
  for (const { id } of before.tasks) {
    const task = after.tasks.find((j) => j.id === id)!
    assert.equal(task.status, id === target.id ? 'cancelled' : 'waiting_approval')
    assert.equal(task.attempts, 0)
  }
  assert.deepEqual(
    after.events.filter((e) => e.type === 'execution.cancelled').map((e) => e.taskId),
    [target.id],
  )
  await admin.call('/tasks/' + target.id + '/approve', {}, 400)
  assert.deepEqual((await state()).orders, before.orders)
})

test('没有匹配的单号或动作时不能撤回最近一笔审批', async (t) => {
  const { send, state } = await conversation(t)
  await send('申请退款 SC20260519')
  const before = await state()
  assert.equal(before.tasks[0].status, 'waiting_approval')
  for (const text of ['不要退款 SC20260518', '不要修改地址', '不要取消订单 SC20260519']) {
    await send(text)
    const after = await state()
    assert.deepEqual(after.tasks, before.tasks, text)
    assert.match(after.sessions[0].messages.at(-1)!.text, /没有匹配|未找到|未匹配/, text)
  }
})

test('否定取消会员、预约或退款不等于撤回订单取消申请', async (t) => {
  const { send, state } = await conversation(t)
  await send('取消订单 SC20260518')
  await send('申请退款 SC20260519')
  const before = await state()
  assert.equal(before.tasks.length, 2)
  assert.ok(before.tasks.every((job) => job.status === 'waiting_approval'))
  for (const text of ['不要取消我的会员', '不要取消这次预约', '不要取消这笔退款']) {
    await send(text)
    const after = await state()
    assert.deepEqual(after.tasks, before.tasks, text)
    assert.ok(!after.events.some((event) => event.type === 'execution.cancelled'), text)
  }
  await send('取消订单 SC20260518 不用了')
  const after = await state()
  assert.deepEqual(
    after.tasks.map((job) => [job.id, job.status, job.attempts]),
    [
      [before.tasks[0].id, 'waiting_approval', 0],
      [before.tasks[1].id, 'cancelled', 0],
    ],
  )
})

test('未报单号的拒绝只撤回最近同类申请，保留另一笔订单和较新的异类申请', async (t) => {
  const { send, state } = await conversation(t)
  await send('申请退款 SC20260518')
  await send('申请退款 SC20260519')
  await send('取消订单 SC20260518')
  await send('不用退款了')
  assert.deepEqual(
    (await state()).tasks.map((j) => [j.capabilityId, j.input.orderId, j.status]),
    [
      ['order.cancel', 'SC20260518', 'waiting_approval'],
      ['order.refund', 'SC20260519', 'cancelled'],
      ['order.refund', 'SC20260518', 'waiting_approval'],
    ],
  )
})

test('否定写操作后明确替代请求，保留其他审批，使用替代分句的单号', async (t) => {
  const { send, state } = await conversation(t)
  await send('取消订单 SC20260518')
  await send('修改地址 SC20260518 地址改为上海市徐汇区天平路100号')
  await send('不要取消订单 SC20260518，改为申请退款 SC20260519')
  const after = await state()
  assert.equal(after.tasks[0].input.text, '申请退款 SC20260519')
  assert.deepEqual(
    after.tasks.map((j) => [j.capabilityId, j.input.orderId, j.status]),
    [
      ['order.refund', 'SC20260519', 'waiting_approval'],
      ['order.address', 'SC20260518', 'waiting_approval'],
      ['order.cancel', 'SC20260518', 'cancelled'],
    ],
  )
  assert.ok(after.tasks.every((j) => j.attempts === 0))
})

test('拒绝分句不参与流程文本条件，查单不会为同一订单再次发起取消审批', async (t) => {
  const { send, state, admin } = await conversation(t)
  const initial = await state()
  const flow = initial.flows[0]
  flow.nodes.find((node) => node.id === 'if')!.value = '取消'
  Object.assign(
    flow.nodes.find((node) => node.id === 'check')!,
    {
      type: 'capability',
      value: 'order.cancel',
      label: '取消订单',
    },
  )
  flow.edges.find((edge) => edge.source === 'check')!.target = 'reply'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...initial.agents[0], flowId: flow.id })
  await send('取消订单 SC20260518')
  const [original] = (await state()).tasks
  assert.equal(original.capabilityId, 'order.cancel')
  assert.equal(original.status, 'waiting_approval')
  const text = '不要取消订单 SC20260518，查订单 SC20260518'
  const preview = await admin.call('/preview', { agentId: 'mia', text })
  await send(text)
  const after = await state()
  assert.deepEqual(
    after.tasks.map((job) => [job.capabilityId, job.status]),
    [
      ['order.query', 'completed'],
      ['order.cancel', 'cancelled'],
    ],
  )
  assert.equal(after.tasks[1].id, original.id)
  assert.equal(preview.intent.type, 'order.query')
  assert.equal(preview.intent.capabilityId, 'order.query')
  assert.deepEqual(preview.nodeIds, ['start', 'if', 'call', 'reply'])
})

async function bindChain(
  { state, admin }: Awaited<ReturnType<typeof conversation>>,
  first: string,
  second: string,
) {
  const initial = await state()
  const flow = initial.flows[0]
  const [start, , , call, reply] = flow.nodes
  call.value = first
  const next = { ...call, id: 'next', label: second, value: second }
  flow.nodes = [start, call, next, reply]
  flow.edges = [
    { id: 'begin', source: start.id, target: call.id },
    { id: 'then', source: call.id, target: next.id },
    { id: 'end', source: next.id, target: reply.id },
  ]
  await admin.call('/flows', flow)
  await admin.call('/agents', {
    ...initial.agents[0],
    flowId: flow.id,
    capabilityIds: [...new Set([...initial.agents[0].capabilityIds, first, second])],
  })
}

test('重启后从历史任务链定位第二步写入，拒绝后不能批准，已完成的读取保持原结果', async (t) => {
  const env = await conversation(t)
  const { send, state, session, admin, reopenWorkspace } = env
  await bindChain(env, 'order.query', 'order.cancel')
  await send('取消订单 SC20260518')
  const first = (await state()).tasks.find((job) => job.capabilityId === 'order.query')!
  assert.equal(first.status, 'waiting_approval')
  await admin.call('/tasks/' + first.id + '/approve', {})
  const before = await state()
  const [pending, completed] = before.tasks
  assert.equal(pending.capabilityId, 'order.cancel')
  assert.equal(pending.status, 'waiting_approval')
  assert.equal(completed.capabilityId, 'order.query')
  assert.equal(completed.status, 'completed')
  assert.equal(pending.dependsOn, completed.id)
  // Persist a legacy intent with only the first capability. The task journal
  // must still determine which operation awaits approval after a restart.
  const { id, type, messageId, ruleId, confidence, revision, status, entities, risk, createdAt } =
    session().intents[0]
  session().intents[0] = {
    id,
    type,
    messageId,
    ruleId,
    confidence,
    revision,
    status,
    entities,
    risk,
    createdAt,
    capabilityId: completed.capabilityId,
  }
  await reopenWorkspace()
  assert.equal(session().intents[0].type, 'order.cancel')
  assert.equal(session().intents[0].capabilityId, 'order.query')
  await send('不要取消订单 SC20260519')
  assert.equal((await state()).tasks.find((job) => job.id === pending.id)?.status, 'waiting_approval')
  await send('不要取消订单 SC20260518')
  const after = await state()
  assert.equal(after.tasks.length, 2)
  assert.deepEqual(
    after.tasks.find((job) => job.id === completed.id),
    completed,
  )
  assert.equal(after.tasks.find((job) => job.id === pending.id)?.status, 'cancelled')
  await admin.call('/tasks/' + pending.id + '/approve', {}, 400)
  await reopenWorkspace()
  const saved = await state()
  assert.equal(saved.tasks.find((job) => job.id === pending.id)?.attempts, 0)
  assert.deepEqual(saved.orders, before.orders)
  assert.deepEqual(
    saved.events.filter((e) => e.type === 'execution.cancelled').map((e) => e.taskId),
    [pending.id],
  )
})

for (const status of ['cancelled', 'failed']) {
  test('后继步骤已 ' + status + ' 时仍能撤回前置步骤的待审批写入', async (t) => {
    const env = await conversation(t)
    const { send, state, admin, reopenWorkspace } = env
    if (status === 'failed') {
      // An unavailable variable fails during local validation, before dispatch.
      await admin.call('/capabilities', {
        id: 'notify',
        name: '通知',
        description: '',
        kind: 'http',
        method: 'POST',
        url: 'http://127.0.0.1:1/notify',
        body: '{"value":"{{missing}}"}',
        risk: 'medium',
        enabled: true,
        timeoutMs: 1000,
      })
    }
    await bindChain(env, 'order.cancel', status === 'failed' ? 'notify' : 'order.query')
    await send('取消订单 SC20260518')
    const [later, first] = (await state()).tasks
    if (status === 'cancelled') await admin.call('/tasks/' + later.id + '/cancel', {})
    await reopenWorkspace()
    const before = await state()
    assert.equal(before.tasks.find((j) => j.id === later.id)?.status, status)
    assert.equal(before.tasks.find((j) => j.id === first.id)?.status, 'waiting_approval')
    await send('不要取消订单 SC20260518')
    const after = await state()
    assert.equal(after.tasks.find((j) => j.id === first.id)?.status, 'cancelled')
    assert.equal(after.tasks.find((j) => j.id === later.id)?.status, status)
    assert.ok(after.tasks.every((j) => j.attempts === 0))
    assert.match(after.sessions[0].messages.at(-1)!.text, /已撤回尚未执行/)
    assert.doesNotMatch(after.sessions[0].messages.at(-1)!.text, /操作已提交/)
    await admin.call('/tasks/' + first.id + '/approve', {}, 400)
    assert.deepEqual((await state()).orders, before.orders)
  })
}

test('拒绝待补号的退款后，只能续接仍有效的取消申请，不能用后续裸单号重启退款', async (t) => {
  const { send, state, reopenWorkspace } = await conversation(t)
  await send('取消订单')
  await send('申请退款')
  const [cancel, refund] = (await state()).sessions[0].intents
  assert.equal(cancel.status, 'missing')
  assert.equal(refund.status, 'missing')
  await send('不要退款了')
  await reopenWorkspace()
  const pending = (await state()).sessions[0].intents
  assert.equal(pending.find((i) => i.id === cancel.id)?.status, 'missing')
  assert.equal(pending.find((i) => i.id === refund.id)?.status, 'cancelled')
  await send('SC20260518')
  const after = await state()
  assert.equal(after.sessions[0].intents.at(-1)?.resumesId, cancel.id)
  assert.equal(after.tasks.length, 1)
  assert.equal(after.tasks[0].capabilityId, 'order.cancel')
  assert.equal(after.tasks[0].input.orderId, 'SC20260518')
  assert.equal(after.tasks[0].status, 'waiting_approval')
  await send('SC20260519')
  assert.ok(!(await state()).tasks.some((j) => j.capabilityId === 'order.refund'))
})

test('中文拒绝语序和空格变化在预览、正式会话中都不触发被拒绝的写入', async (t) => {
  const { admin, guest } = await environment(t)
  for (const text of [
    '请勿退款 SC20260518',
    '先不要 退款 SC20260518',
    '我不想要退款 SC20260518',
    '请不要把订单 SC20260518 取消',
    '请不要把订单 SC20260518 给取消',
    '我不需要给 SC20260518 退款',
    '我没有要求退款 SC20260518',
    '请不要把订单 SC20260518 的收货地址改为上海市徐汇区天平路100号',
    '退款 SC20260518 不需要了',
  ]) {
    await t.test(text, async () => {
      const { id } = await guest.call('/sessions', {}, 201)
      const { intents }: { intents: Intent[] } = await admin.call('/preview', { agentId: 'mia', text })
      await guest.call('/sessions/' + id + '/messages', { text })
      const state: State = await admin.call('/state')
      const denied = ['order.cancel', 'order.refund', 'order.address']
      assert.deepEqual(
        state.tasks
          .filter((job) => job.sessionId === id && denied.includes(job.capabilityId))
          .map((j) => j.capabilityId),
        [],
      )
      assert.ok(!intents.some((i) => denied.includes(i.type)))
    })
  }
})

test('并列拒绝分别绑定操作与订单，不把第二个单号归给第一项退款', async (t) => {
  const { admin, guest } = await environment(t)
  for (const joiner of [' 也', ' 同时', '、', '，', ' 并且', ' ', '']) {
    await t.test('分隔符 ' + JSON.stringify(joiner), async () => {
      const { id } = await guest.call('/sessions', {}, 201)
      const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
      await send('申请退款 SC20260518')
      await send('申请退款 SC20260519')
      await send('取消订单 SC20260519')
      await send('不要退款 SC20260518' + joiner + '不要取消订单 SC20260519')
      const { tasks }: State = await admin.call('/state')
      const own = tasks.filter((job) => job.sessionId === id)
      assert.deepEqual(
        own.map((j) => [j.capabilityId, j.input.orderId, j.status]),
        [
          ['order.cancel', 'SC20260519', 'cancelled'],
          ['order.refund', 'SC20260519', 'waiting_approval'],
          ['order.refund', 'SC20260518', 'cancelled'],
        ],
      )
      assert.ok(own.every((j) => j.attempts === 0))
    })
  }
})

test('拒绝中的裸数字只匹配确切单号，残缺、含金额或多义数字不回退最近审批', async (t) => {
  const { send, state } = await conversation(t)
  await send('申请退款 订单号 123456')
  await send('申请退款 SC20260519')
  const before = await state()
  assert.deepEqual(
    before.tasks.map((j) => j.input.orderId),
    ['SC20260519', '123456'],
  )
  for (const text of [
    '不要退款 999999',
    '不要退款 99',
    '不要退款 123456 元',
    '不要退款 123 456',
    '不要退款 123,456',
    '不要退款，999999',
    '999999，不要退款',
    '不要退款 一二三四五六',
    '不要退款 ٩٩٩٩٩٩',
    '不要退款 SC20260518 但要查订单 SC20260519',
    "don't refund 1234567890123456789012345",
  ]) {
    await send(text)
    assert.deepEqual((await state()).tasks, before.tasks, text)
  }
  await send('不要退款 123456')
  await send('不要退款 １２３４５６')
  const after = await state()
  assert.deepEqual(
    after.tasks.map((j) => [j.id, j.status]),
    [
      [before.tasks[0].id, 'waiting_approval'],
      [before.tasks[1].id, 'cancelled'],
    ],
  )
  assert.equal(after.events.filter((e) => e.type === 'execution.cancelled').length, 1)
})
