import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, note, orderId, other } from './connectorFixture.ts'
import { planEvaluation } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'

const origin = '上海市金星路8号'
const alternate = '北京市朝阳路19号'
const address = (value = origin, id = orderId) => '修改收货地址为' + value + ' ' + id
const external = 'warehouse.address'

async function warehouse(t: TestContext) {
  const setup = await fixture(t)
  const { env, admin, cap } = setup
  await admin.call('/capabilities', {
    ...cap,
    id: external,
    name: '仓库改址',
    url: cap.url.replace('/refund', '/address'),
  })
  const agent = env.store.state.agents[0]
  await admin.call('/rules', {
    ...env.store.state.rules.find((r) => r.type === 'order.address'),
    capabilityId: external,
  })
  const flow = structuredClone(env.store.state.flows[0])
  const trigger = flow.nodes.find((n) => n.type === 'trigger')!
  const call = flow.nodes.find((n) => n.type === 'capability')!
  flow.nodes = [
    { ...trigger, value: 'order.address' },
    { ...trigger, id: 'other', value: '*' },
    { ...call, id: 'default', value: '' },
  ]
  flow.edges = [{ id: 'fallback', source: 'other', target: 'default' }]
  let source = trigger.id
  for (const [n, value] of ['order.query', external, 'order.query'].entries()) {
    const target = 'n' + n
    flow.nodes.push({ ...call, id: target, value, x: 200 * (n + 1) })
    flow.edges.push({ id: 'e' + n, source, target })
    source = target
  }
  await admin.call('/flows', flow)
  await admin.call('/agents', {
    ...agent,
    flowId: flow.id,
    capabilityIds: [...agent.capabilityIds, external],
  })
  async function open() {
    const user = await setup.open()
    const reply = () => user.session().messages.at(-1)!.text
    async function deny(text: string) {
      const prior = user.jobs().map((j) => j.id)
      assert.deepEqual(
        planTurn(env.store.state, 'mia', text).flatMap((p) => p.calls),
        [],
        text,
      )
      await user.send(text)
      assert.deepEqual(
        user.jobs().map((j) => j.id),
        prior,
        text,
      )
      const m = user.session().messages.findLast((m) => m.role === 'user')!
      const source = {
        id: 'test',
        agentId: 'mia',
        text,
        expected: 'unknown',
        origin: { kind: 'turn' as const, sessionId: user.id, messageId: m.id },
      }
      assert.deepEqual(
        planEvaluation(env.store.state, source).flatMap((p) => p.calls),
        [],
        text,
      )
      const snapshot = await admin.call('/evaluations/branch', {
        sessionId: user.id,
        messageId: m.id,
        inputs: [text],
        sandbox: { tools: {} },
      })
      assert.deepEqual(snapshot.branch[0].jobs, [], text)
      assert.deepEqual(snapshot.original.jobs, [], text)
      return reply()
    }
    const edit = () => user.jobs().find((j) => j.capabilityId === external)!
    return { ...user, deny, edit, reply }
  }
  return { ...setup, open }
}

test('撤回改址不是取消订单。已批准前置查询后，仅撤回完全匹配的改址并阻断后继步骤', async (t) => {
  const { env, admin, open, traffic } = await warehouse(t)
  const before = structuredClone(env.store.state.orders)
  const { send, jobs, deny, edit } = await open()
  await send(address())
  const head = jobs().find((j) => j.id === edit().dependsOn)!
  await admin.call('/tasks/' + head.id + '/approve', {})
  assert.equal(head.status, 'completed')
  await env.reopenWorkspace()
  for (const text of [
    '不要' + address(alternate),
    '撤回' + address(origin, other),
    '请取消我的改址申请 ' + other,
    '不要重新' + address(alternate),
  ]) {
    assert.match(await deny(text), /没有匹配|保持不变/, text)
    assert.equal(edit().status, 'waiting_approval')
  }
  for (const text of [
    '不要重新' + address(),
    '请保留原申请，不要重复提交改址 ' + orderId,
    'Do not submit another address change request for ' + orderId,
  ]) {
    assert.match(await deny(text), /没有重复提交.*SC20260518.*等待审批.*如需撤回/, text)
    assert.equal(edit().status, 'waiting_approval')
  }
  assert.match(await deny('请取消我的改址申请 ' + orderId), /已撤回.*SC20260518.*修改地址/)
  await env.reopenWorkspace()
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.status, j.attempts]),
    [
      ['order.query', 'cancelled', 0],
      [external, 'cancelled', 0],
      ['order.query', 'completed', 1],
    ],
  )
  await admin.call('/tasks/' + edit().id + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
  assert.deepEqual(env.store.state.orders, before)
})

test('显式撤回原申请优先于仅防重复，门牌与单号分开绑定，异址和异单保持不变', async (t) => {
  const { env, admin, open, traffic } = await warehouse(t)
  for (const [request, stop] of [
    [address(), '不要' + address()],
    [address(), '不要改成' + origin + '了'],
    [address(), '我不改了'],
    ['退款 ' + orderId, '请撤回订单 ' + orderId + ' 的退款申请'],
    ['取消订单 ' + orderId, '撤回刚才的取消订单申请'],
    ['取消订单 ' + orderId, '取消撤单申请 ' + orderId],
    ['退款 ' + orderId, '不要重复提交退款 ' + orderId + '，撤回原申请'],
  ]) {
    const { send, jobs, deny } = await open()
    await send(request)
    assert.ok(jobs().length > 0)
    assert.match(await deny('不要重复提交'), /原申请仍在等待审批/)
    assert.match(await deny(stop), /已撤回/, stop)
    assert.ok(
      jobs().every((j) => j.status === 'cancelled' && j.attempts === 0),
      stop,
    )
    await admin.call('/tasks/' + jobs()[0].id + '/approve', {}, 400)
  }
  assert.ok(!env.store.state.events.some((e) => e.type === 'execution.dispatched'))
  assert.equal(traffic.length, 0)
})

test('已提交的改址保留原始回执，待核实与已执行都不得回复已撤回或再次派发', async (t) => {
  const { env, admin, open, traffic } = await warehouse(t)
  const { send, edit, jobs, reply } = await open()
  await send(address())
  await admin.call('/tasks/' + edit().dependsOn + '/approve', {})
  const path = '/tasks/' + edit().id
  await admin.call(path + '/approve', {})
  for (let n = 0; n < 100 && edit().status !== 'uncertain'; n++) await delay(20)
  assert.equal(edit().status, 'uncertain')
  for (const stage of ['uncertain', 'completed']) {
    const before = structuredClone(jobs())
    for (const text of ['不要重新' + address(), '请取消我的改址申请 ' + orderId, '撤回' + address()]) {
      await send(text)
      assert.match(reply(), stage === 'uncertain' ? /结果尚未确认.*核实/ : /已执行.*未撤回/)
      assert.doesNotMatch(reply(), /已撤回|尚未执行/)
      assert.deepEqual(jobs(), before)
    }
    if (stage === 'uncertain') {
      await admin.call(path + '/reconcile', {
        orderId,
        updatedAt: edit().updatedAt,
        outcome: 'executed',
        note,
      })
      await env.reopenWorkspace()
      assert.equal(edit().status, 'completed')
    }
  }
  assert.equal(traffic.length, 1)
})

test('撤回补号中的原申请或只防重复时，不能被后续裸单号唤起', async (t) => {
  const { open, traffic } = await warehouse(t)
  for (const [request, stop] of [
    ['退款', 'Do not submit another one'],
    ['修改收货地址为' + origin, '刚才的改址不用了'],
    ['取消订单', '撤回原申请'],
  ]) {
    const { send, jobs } = await open()
    await send(request)
    await send(stop)
    await send(orderId)
    assert.ok(
      jobs().every((j) => j.capabilityId === 'order.query'),
      stop,
    )
  }
  assert.equal(traffic.length, 0)
})

test('原退款已执行，否定回复同时保留独立的同单或异单物流问题', async (t) => {
  const { open, admin, traffic } = await warehouse(t)
  const { send, approve, path, review, jobs, reply } = await open()
  await send('退款 ' + orderId)
  assert.equal((await approve()).status, 'uncertain')
  await admin.call(path() + '/reconcile', review())
  for (const [text, id] of [
    ['我只想查 ' + other + ' 的物流，不要退款 ' + orderId, other],
    [orderId + ' 的包裹到哪了？不退款', orderId],
    ['查查 ' + orderId + ' 的包裹，退款不用办了', orderId],
  ]) {
    const count = jobs().length
    await send(text)
    assert.equal(jobs().length, count + 1)
    assert.equal(jobs()[0].capabilityId, 'logistics.query')
    assert.equal(jobs()[0].input.orderId, id)
    assert.match(reply(), /SC20260518.*已执行.*未撤回/)
    assert.match(reply(), new RegExp(id + '.*状态'))
  }
  assert.equal(traffic.length, 1)
})

test('两笔待审的改址有相同门牌，失去焦点后须明确订单，不能按其他查询猜测', async (t) => {
  const { open, traffic } = await warehouse(t)
  const { send, jobs, reply } = await open()
  await send(address())
  await send(address(origin, other))
  await send('营业时间')
  const before = structuredClone(jobs())
  for (const text of ['不要改成' + origin + '了', '不要重新修改收货地址为' + origin, '不要重复提交']) {
    await send(text)
    assert.match(reply(), /请说明完整订单号.*保持不变/, text)
    assert.deepEqual(jobs(), before)
  }
  await send('撤回' + address(origin, other))
  const owner = before.find((j) => j.input.orderId === other && j.capabilityId === external)!.intentId
  assert.deepEqual(
    jobs().filter((j) => j.intentId !== owner),
    before.filter((j) => j.intentId !== owner),
  )
  const withdrawn = jobs().filter((j) => j.intentId === owner)
  assert.equal(withdrawn.length, 3)
  assert.ok(withdrawn.every((j) => j.status === 'cancelled' && !j.attempts))
  assert.equal(traffic.length, 0)
})

test('上一笔退款问结果只读取唯一申请，异单插问不串单，多个候选不猜测也不撤回', async (t) => {
  const { open, traffic } = await warehouse(t)
  const { send, approve, jobs, reply, session } = await open()
  await send('退款 ' + orderId)
  assert.equal((await approve()).status, 'uncertain')
  const original = jobs()[0]
  await send('查物流 ' + other)
  const count = jobs().length
  await send('上一笔退款有结果了吗？')
  assert.equal(jobs().length, count)
  assert.match(reply(), /SC20260518.*尚未确认/)
  assert.equal(session().intents.at(-1)?.inquiryIntentId, original.intentId)
  await send('退款 ' + other)
  const before = structuredClone(jobs())
  await send('上一笔退款有结果了吗？')
  assert.match(reply(), /无法确定唯一订单|请.*订单号/)
  assert.deepEqual(jobs(), before)
  assert.equal(traffic.length, 1)
})

test('停用原写能力不披露核实结果，未派发的申请仍可撤销，旧窗口审批失效', async (t) => {
  const { env, open, admin, traffic } = await warehouse(t)
  const first = await open()
  const second = await open()
  await first.send('退款 ' + orderId)
  assert.equal((await first.approve()).status, 'uncertain')
  await admin.call(first.path() + '/reconcile', first.review())
  await second.send('退款 ' + orderId)
  const agent = env.store.state.agents[0]
  await admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((id) => id !== first.current().capabilityId),
  })
  await env.reopenWorkspace()
  for (const text of ['不要重复申请退款 ' + orderId, '撤回退款申请 ' + orderId]) {
    await first.send(text)
    assert.match(first.reply(), /无法查询.*人工客服/)
    assert.doesNotMatch(first.reply(), /已执行|已退款|已撤回/)
  }
  await second.send('撤回退款申请 ' + orderId)
  assert.equal(second.current().status, 'cancelled')
  await admin.call(second.path() + '/approve', {}, 400)
  assert.equal(traffic.length, 1)
})

test('刚才的申请优先关闭缺地址的订单，不撤回较早其他订单；咨询取消申请状态只读', async (t) => {
  const { open, traffic } = await warehouse(t)
  const { send, jobs, current, session, reply } = await open()
  await send('退款 ' + orderId)
  await send('修改地址 ' + other)
  const latest = session().intents.at(-1)!
  assert.equal(latest.status, 'missing')
  await send('撤回刚才的申请')
  assert.equal(latest.status, 'cancelled')
  assert.equal(current().status, 'waiting_approval')
  await send('查订单 ' + other)
  await send('撤回刚才的申请')
  assert.match(reply(), /请说明完整订单号.*保持不变/)
  assert.equal(current().status, 'waiting_approval')
  await send('不要重复提交退款 ' + orderId + '，查物流 ' + other)
  assert.equal(jobs()[0].capabilityId, 'logistics.query')
  assert.equal(jobs()[0].input.orderId, other)
  assert.match(reply(), /没有重复提交.*等待审批/)
  const unchanged = structuredClone(jobs())
  for (const text of [
    '订单 ' + other + ' 之前的取消申请有没有生效',
    '可以查一下 ' + orderId + ' 的取消申请状态吗？',
  ]) {
    await send(text)
    assert.equal(session().intents.at(-1)?.inquiryFor, 'order.cancel')
    assert.match(reply(), /本次会话中没有找到订单/)
    assert.deepEqual(jobs(), unchanged)
  }
  assert.equal(traffic.length, 0)
})
