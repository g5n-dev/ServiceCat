import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

const a = 'SC20260518'
const b = 'SC20260519'

async function call(env: Awaited<ReturnType<typeof environment>>, channel = 'voice') {
  const { id } = await env.guest.call('/sessions', { channel }, 201)
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
  const send = (text: string) =>
    env.guest.call('/sessions/' + id + '/messages', { text, clientMessageId: randomUUID() })
  const replay = async () => {
    const { text, id: messageId } = user()
    const source = { messageId, sessionId: id }
    const sample = prepareEvaluations(env.store.state)({
      id: 'speech',
      agentId: session().agentId,
      expected: 'unknown',
      text,
      origin: { ...source, kind: 'turn' },
    })
    const { original } = await env.admin.call('/evaluations/branch', {
      ...source,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.equal(original.text, text)
    const capabilities = sample.plan().flatMap((p) => p.calls.map((c) => c.id))
    assert.deepEqual(
      original.jobs.map((job: { capabilityId: string }) => job.capabilityId),
      capabilities,
    )
    return capabilities
  }
  return { id, session, user, send, jobs, replay }
}

test('停顿不改变拒绝，预览和带通配触发器的会话均不进入写分支', () => {
  const state = seed(false)
  state.agents[0].flowId = state.flows[0].id
  state.flows[0].nodes.find((n) => n.id === 'call')!.value = 'order.cancel'
  for (const text of [
    '不要,取消昨天的订单。',
    '不要。取消订单 ' + a,
    '请别、申请退款 ' + a,
    '不 要，取 消 订 单 ' + a,
    '不要！修改收货地址 ' + a,
    '不要，' + a,
    '不要直接取消昨天的订单',
    '不 要 直 接 取消订单 ' + a,
    '不要，马上帮我取消订单 ' + a,
    '不要，请帮我取消订单 ' + a,
    '不要再，取消昨天的订单',
    '不要把，订单 ' + a + ' 取消',
    '先不要现在退款 ' + a,
    '取消订单 ' + a + '，不用了。',
    '取消订单 ' + a + '，还是不要了。',
    '申请退款 ' + a + '。算了',
    '不要 ' + a,
    "Don't, cancel my order " + a,
  ]) {
    const plans = planTurn(state, 'mia', text)
    assert.deepEqual(
      plans.flatMap((p) => p.calls),
      [],
      text,
    )
    assert.ok(
      plans.every((p) => !p.nodeIds?.length),
      text,
    )
  }
})

test('断句和空格后的订单号只撤回指定申请，保留改口后的新动作', async (t) => {
  const env = await environment(t)
  for (const text of [
    '不要取消，SC 20260518',
    '不要 取 消，订 单 号 SC 20260518',
    '不要，取消，订单，SC 20260518',
    '不要取消，订单号是 SC 20260518',
    '不要取消订单，订单号是 SC 20260518',
    '不要取消，单号为 SC 20260518',
    '不要取消，是 SC 20260518 这单',
    '不要，取消订单 SC 20260518。改为退款 SC 20260519',
  ]) {
    await t.test(text, async () => {
      const { send, jobs, user, replay } = await call(env)
      await send('取消订单 ' + a)
      await send('取消订单 ' + b)
      await send(text)
      assert.equal(user().text, text)
      const replace = text.includes('改为')
      assert.deepEqual(
        jobs().map((j) => [j.capabilityId, j.input.orderId, j.status]),
        [
          ...(replace ? [['order.refund', b, 'waiting_approval']] : []),
          ['order.cancel', b, 'waiting_approval'],
          ['order.cancel', a, 'cancelled'],
        ],
      )
      assert.deepEqual(await replay(), replace ? ['order.refund'] : [])
      if (replace) {
        const [job] = jobs()
        assert.equal(job.input.text, '退款 SC 20260519')
        await env.admin.call('/tasks/' + job.id + '/approve', {})
        assert.equal(jobs()[0].status, 'completed')
      }
    })
  }
})

test('否定与报号切成多段后不借旧单，不把数字片段补给待办，历史复测和分支一致', async (t) => {
  const env = await environment(t)
  for (const turns of [
    ['不要，取消订单 ' + a],
    ['查订单 ' + a, '不要。', '嗯', '取消订单'],
    ['不要', '取消昨天的订单'],
    ['申请退款', '不要。', '停一下', a],
    ['取消订单', '不要，' + a],
    ['取消订单', '不要 SC 20260518'],
    ['申请退款', '不要', '123456'],
    ['申请退款 ' + b, '不要取消会员，' + a],
    ['取消订单 ' + b, '不要取消，退款，' + a],
    ['取消订单 SC', '20260518'],
    ['取消订单 S', 'C20260518'],
    ['申请退款 S', 'C 20260519'],
    ['申请退款 SC2026', '0519'],
    ['不要取消订单 SC', '20260518'],
  ]) {
    await t.test(turns.join(' → '), async () => {
      const { id, send, jobs, session, user, replay } = await call(env)
      for (const text of turns.slice(0, -1)) await send(text)
      const text = turns.at(-1)!
      await env.reopenWorkspace()
      const before = structuredClone(jobs())
      await env.admin.call('/sessions/' + id + '/partial', { text })
      await send(text)
      assert.equal(user().text, text)
      assert.deepEqual(jobs(), before)
      assert.ok(!session().intents.some((i) => i.status === 'provisional'))
      assert.deepEqual(await replay(), [])
      if (turns[0] === '申请退款' || turns[0] === '取消订单')
        assert.equal(session().intents[0].status, 'cancelled')
      if (text.startsWith('取消') || text === '20260518')
        assert.match(session().messages.at(-1)!.text, /完整订单号/)
    })
  }
})

test('分段报号后仍可明确确认、重新报完整单号，普通文字会话不跨条拼接', async (t) => {
  const env = await environment(t)
  for (const [channel, turns] of [
    ['voice', ['不要。', '重新办理取消订单 ' + a]],
    ['chat', ['不要。', '取消订单 ' + a]],
    ['voice', ['查订单 ' + a, '不要取消会员', '取消订单 ' + a]],
    ['voice', ['取消订单 ' + a, '继续取消订单 SC', '20260518', '继续取消订单 ' + a]],
  ] as const) {
    const { send, jobs } = await call(env, channel)
    for (const text of turns) await send(text)
    assert.deepEqual(
      jobs()
        .filter((j) => j.approval)
        .map((j) => [j.input.orderId, j.status]),
      [[a, 'waiting_approval']],
    )
  }
})

test('旧审批只核验自身与它之前的原话，重启后不得派发拒绝的操作', async (t) => {
  const env = await environment(t)
  for (const [text, prefix] of [
    ['不要，取消订单 ' + a, ''],
    ['取消订单', '不要。'],
    [a, '不要。'],
    ['20260518', '取消订单 SC'],
    ['不要，' + a, ''],
  ]) {
    const { send, jobs, session, user } = await call(env)
    await send('查订单 ' + a)
    await send('取消订单 ' + a)
    const [job] = jobs()
    const current = user()
    job.input.text = text
    current.text = text
    if (prefix) {
      const id = randomUUID()
      session().messages.splice(session().messages.indexOf(current), 0, {
        id,
        turnId: id,
        role: 'user',
        text: prefix,
        createdAt: current.createdAt - 1,
      })
    }
    await send('谢谢')
    const orders = structuredClone(env.store.state.orders)
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const saved = jobs().find((j) => j.id === job.id)!
    assert.equal(saved.status, 'failed', text)
    assert.equal(saved.attempts, 0)
    assert.match(saved.error!, /重新发起/)
    assert.deepEqual(env.store.state.orders, orders)
    assert.ok(!env.store.state.events.some((e) => e.taskId === saved.id && e.type === 'execution.dispatched'))
  }
})

test('单独礼貌语与拆开的否定不会授权下一段，插问后裸否定不唤醒悬置的写请求', async (t) => {
  const env = await environment(t)
  for (const turns of [
    ['Don’t.', 'please', 'cancel order ' + a],
    ['Don', "'t.", 'kindly', 'refund order ' + a],
    ['Do.', 'not.', 'cancel order ' + a],
    ['不', '要', '请', '退款 ' + a],
    ['取消订单', '营业时间', '不要。', '营业时间', a],
    ['申请退款', '查物流 ' + b, 'Don’t.', a, a],
    ['取消订单', '营业时间', 'Do.', 'not.', '营业时间', a],
  ]) {
    const { id, send, jobs, replay, session } = await call(env)
    for (const text of turns.slice(0, -1)) await send(text)
    const text = turns.at(-1)!
    const partial = await env.admin.call('/sessions/' + id + '/partial', { text })
    if (/cancel|refund|退款/.test(text)) assert.equal(partial.intent, null)
    await send(text)
    const writes = (name: string) => /^order\.(refund|cancel|address)$/.test(name)
    assert.deepEqual(
      jobs().filter((j) => writes(j.capabilityId)),
      [],
      turns.join(' → '),
    )
    assert.deepEqual((await replay()).filter(writes), [])
    assert.deepEqual(
      session()
        .messages.filter((m) => m.role === 'user')
        .map((m) => m.text),
      turns,
    )
  }
})

test('拒绝待补号与已存在的另一审批隔离，主动重述可以重新送审', async (t) => {
  const env = await environment(t)
  const { send, jobs, session } = await call(env)
  await send('申请退款 ' + b)
  await send('取消另一笔订单')
  const missing = session().intents.at(-1)!
  assert.equal(missing.status, 'missing')
  assert.equal(missing.entities.orderId, undefined)
  for (const text of ['营业时间', 'Don’t.', '营业时间', a]) await send(text)
  assert.ok(missing.contextClosed)
  const approvals = () =>
    jobs()
      .filter((j) => j.approval)
      .map((j) => [j.capabilityId, j.input.orderId, j.status, j.attempts])
  assert.deepEqual(approvals(), [['order.refund', b, 'waiting_approval', 0]])
  await send('重新办理取消订单 ' + a)
  assert.deepEqual(approvals(), [
    ['order.cancel', a, 'waiting_approval', 0],
    ['order.refund', b, 'waiting_approval', 0],
  ])
})
