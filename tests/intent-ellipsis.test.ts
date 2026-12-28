import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { isOrderWrite } from '../server/orderWritePolicy.ts'
import { environment } from './httpFixture.ts'

type Env = Awaited<ReturnType<typeof environment>>
const a = 'SC20260518'
const b = 'SC20260519'

async function start(env: Env) {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id).reverse()
  const writes = () => jobs().filter((j) => isOrderWrite(j.capabilityId))
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const approve = (taskId: string, status = 200) =>
    env.admin.call('/tasks/' + taskId + '/approve', {}, status)
  async function replay() {
    const { text, id: messageId } = user()
    const origin = { kind: 'turn' as const, sessionId: id, messageId }
    const before = structuredClone(jobs())
    const source = prepareEvaluations(env.store.state)({
      id: 'ellipsis',
      text,
      agentId: session().agentId,
      origin,
      expected: 'unknown',
    })
    assert.equal(source.contextError, undefined, text)
    const plans = source.plan()
    const { original, branch } = await env.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    for (const turn of [original, ...branch]) {
      assert.deepEqual(
        turn.jobs.map((j: { capabilityId: string }) => j.capabilityId),
        plans.flatMap((p) => p.calls.map((c) => c.id)),
        text,
      )
    }
    assert.deepEqual(jobs(), before, text)
    return plans
  }
  return { session, user, jobs, writes, send, approve, replay }
}

test('补号时重复动词和跨轮复述不会丢失未发货条件，也不新增无条件审批', async (t) => {
  const env = await environment(t)
  for (const answer of [b, '退款 ' + b, '是的，帮我退款，单号是 ' + b]) {
    const { send, session, writes, jobs, approve, replay } = await start(env)
    await send('只有未发货才退款')
    const first = session().intents.at(-1)!
    assert.equal(first.status, 'missing')
    await send(answer)
    const [write] = writes()
    assert.equal(write.input.shipping_status, 'not_shipped')
    assert.equal(session().intents.find((i) => i.id === write.intentId)?.resumesId, first.id)
    const [plan] = await replay()
    assert.equal(plan.intent.entities.shipping_status, 'not_shipped')
    await env.reopenWorkspace()
    for (const text of ['退款', '退款刚才那笔', '查订单 ' + a + '，退款 ' + b]) {
      await send(text)
      assert.deepEqual(
        writes().map((j) => j.id),
        [write.id],
        text,
      )
      const plans = await replay()
      assert.ok(plans.every((p) => !p.calls.some((c) => isOrderWrite(c.id))))
      assert.equal(
        plans.find((p) => p.intent.type === 'order.refund')?.intent.entities.shipping_status,
        'not_shipped',
      )
    }
    assert.equal(jobs().at(-1)?.input.orderId, a)
    await approve(write.id)
    assert.equal(writes()[0].status, 'failed')
    assert.equal(env.store.state.orders?.find((o) => o.id === b)?.status, '已发货')
  }
})

test('新增条件使同单旧授权失效，保留另一笔审批，重新批准仍按条件执行', async (t) => {
  const env = await environment(t)
  const { send, writes, approve, replay } = await start(env)
  await send('退款 ' + a)
  await send('退款 ' + b)
  await send('只有未发货才退款')
  const [other, old, next] = writes()
  assert.equal(other.status, 'waiting_approval')
  assert.equal(old.status, 'cancelled')
  assert.equal(old.attempts, 0)
  assert.equal(next.input.shipping_status, 'not_shipped')
  assert.equal(next.input.orderId, b)
  assert.equal(next.status, 'waiting_approval')
  const [plan] = await replay()
  assert.equal(plan.intent.entities.shipping_status, 'not_shipped')
  await env.reopenWorkspace()
  await approve(old.id, 400)
  await approve(next.id)
  assert.deepEqual(
    writes().map((j) => j.status),
    ['waiting_approval', 'cancelled', 'failed'],
  )
  await approve(other.id)
  assert.deepEqual(
    env.store.state.orders?.map((o) => o.status),
    ['已退款', '已发货'],
  )
})

test('只补充限定或撤销时不猜测新的授权，随后的裸号与动词也不能脱离条件', async (t) => {
  const env = await environment(t)
  for (const fragment of [
    '如果未发货的话',
    '如果发货了就不要退了',
    '只在没发货的时候退',
    '没有手续费才退',
    '等我确认再操作',
  ]) {
    const { send, writes, approve, replay } = await start(env)
    await send('退款 ' + b)
    await send(fragment)
    const [old] = writes()
    assert.equal(old.status, 'cancelled', fragment)
    assert.equal(old.attempts, 0)
    await approve(old.id, 400)
    assert.ok((await replay()).every((p) => !p.calls.length))
  }
  for (const prefix of [
    ['退款', '如果没发货的话', b],
    ['退款', b + ' 如果没发货的话', b],
    ['查订单 ' + b, '如果没发货的话'],
    ['如果还没发货的话', '请'],
  ]) {
    const { send, writes, replay } = await start(env)
    for (const text of prefix) await send(text)
    await send('退款 ' + b)
    assert.deepEqual(writes(), [], prefix.join(' / '))
    assert.ok((await replay()).every((p) => !p.calls.length))
    await send('只有未发货才退款 ' + b)
    assert.deepEqual(
      writes().map((j) => j.input.shipping_status),
      ['not_shipped'],
    )
  }
})

test('“这单”只指向当前订单，短句拒绝和进度询问不误撤其他订单', async (t) => {
  const env = await environment(t)
  const { send, writes, replay, jobs } = await start(env)
  await send('退款 ' + a)
  await send('查订单 ' + b)
  await send('这单不用退了')
  await send('不要退款这单')
  assert.equal(writes()[0].status, 'waiting_approval')
  await send('退款 ' + b)
  await send('未发货吗？')
  await send('刚才的退款怎么样了')
  assert.equal(jobs().at(-1)?.capabilityId, 'order.query')
  assert.equal(jobs().at(-1)?.input.orderId, b)
  assert.deepEqual(
    writes().map((j) => j.status),
    ['waiting_approval', 'waiting_approval'],
  )
  await send('这单先别退了')
  assert.deepEqual(
    writes().map((j) => j.status),
    ['waiting_approval', 'cancelled'],
  )
  await send('申请退款 ' + a)
  await send('撤销刚才的申请')
  assert.deepEqual(
    writes().map((j) => j.status),
    ['cancelled', 'cancelled'],
  )
  assert.ok((await replay()).every((p) => !p.calls.length))
})

test('先查后写流程按实际待办接收补充条件，已完成后复述仅返回回执', async (t) => {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  flow.nodes.find((n) => n.id === 'if')!.value = 'intent=order.refund'
  const call = flow.nodes.find((n) => n.id === 'call')!
  flow.nodes.push({ ...call, id: 'lookup', label: '查看订单', value: 'order.query' })
  flow.edges.find((e) => e.target === 'call' && e.source === 'check')!.target = 'lookup'
  flow.edges.push({ id: 'after', source: 'lookup', target: 'call' })
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const { send, session, jobs, writes, approve, replay } = await start(env)
  await send('申请退款 ' + a)
  assert.match(session().messages.at(-1)!.text, /后续步骤.*退款.*尚未执行/)
  await approve(jobs()[0].id)
  assert.equal(jobs()[0].status, 'completed')
  assert.equal(writes()[0].status, 'waiting_approval')
  await send('只有未发货才退款')
  const [old, next] = writes()
  assert.equal(old.status, 'cancelled')
  assert.equal(next.input.shipping_status, 'not_shipped')
  await replay()
  await env.reopenWorkspace()
  await approve(old.id, 400)
  await approve(jobs()[2].id)
  await approve(next.id)
  assert.equal(writes()[1].status, 'completed')
  await send('退款刚才那笔')
  assert.match(session().messages.at(-1)!.text, /已退款/)
  assert.equal(jobs().length, 4)
  assert.deepEqual(
    writes().map((j) => j.attempts),
    [0, 1],
  )
  assert.ok((await replay()).every((p) => !p.calls.length))
})

test('补号复述明确改为已发货时用最近条件，单独改号不删除已有条件', async (t) => {
  const env = await environment(t)
  const { send, writes, approve, replay, session } = await start(env)
  await send('只有未发货才退款')
  const first = session().intents[0]
  await send('只有已发货才退款 ' + a)
  assert.equal(writes()[0].input.shipping_status, 'shipped')
  assert.equal(session().intents.at(-1)?.resumesId, first.id)
  assert.match(session().messages.at(-1)!.text, /仅在订单已发货/)
  await send('改为退款 ' + b)
  const [old, current] = writes()
  assert.equal(old.status, 'cancelled')
  assert.equal(current.input.shipping_status, 'shipped')
  assert.equal(current.input.orderId, b)
  await replay()
  await approve(current.id)
  assert.equal(writes()[1].status, 'completed')
})

test('更正号码或撤回刚才申请只影响最近授权，不把撤回误派为取消订单', async (t) => {
  const env = await environment(t)
  for (const phrase of ['改成', '改为', '换成', '我说的是', '不是这单，是', '改为退款']) {
    const { send, writes, replay } = await start(env)
    await send('退款 ' + b)
    await send(phrase + ' ' + a)
    assert.deepEqual(
      writes().map((j) => [j.input.orderId, j.status]),
      [
        [b, 'cancelled'],
        [a, 'waiting_approval'],
      ],
      phrase,
    )
    await replay()
  }
  for (const phrase of [
    '取消刚才那个申请',
    '撤回刚才那笔',
    '取消退款申请',
    '刚才那笔不要了',
    a + ' 退款先别办',
  ]) {
    const { send, writes, replay } = await start(env)
    await send('退款 ' + b)
    await send('退款 ' + a)
    await send(phrase)
    assert.deepEqual(
      writes().map((j) => [j.input.orderId, j.status]),
      [
        [b, 'waiting_approval'],
        [a, 'cancelled'],
      ],
      phrase,
    )
    assert.ok((await replay()).every((p) => !p.calls.length))
  }
})

test('不支持的条件在重启、插问与复述后也不能降级为无条件写入', async (t) => {
  const env = await environment(t)
  const { send, session, writes, replay } = await start(env)
  await send('如果总价超过500元才退款')
  await env.reopenWorkspace()
  await send('营业时间')
  await send('退款 ' + b)
  assert.deepEqual(writes(), [])
  assert.equal(session().intents.at(-1)?.status, 'blocked')
  assert.ok((await replay()).every((p) => !p.calls.length))
  await send('如果未发货才退款 ' + b)
  assert.deepEqual(
    writes().map((j) => j.input.shipping_status),
    ['not_shipped'],
  )
})
