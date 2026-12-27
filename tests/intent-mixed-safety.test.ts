import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { isOrderWrite } from '../server/orderWritePolicy.ts'
import { planPreview } from '../server/intent.ts'
import { environment } from './httpFixture.ts'

const a = 'SC20260518',
  b = 'SC20260519'
type Env = Awaited<ReturnType<typeof environment>>

async function conversation(env: Env) {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const session = () => env.store.getSession(id)!
  const input = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id).reverse()
  const writes = () => jobs().filter((j) => isOrderWrite(j.capabilityId))
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  async function replay() {
    const { text, id: messageId } = input()
    const origin = { kind: 'turn' as const, sessionId: id, messageId }
    const sample = prepareEvaluations(env.store.state)({
      id: 'mixed',
      text,
      origin,
      agentId: session().agentId,
      expected: 'unknown',
    })
    assert.equal(sample.contextError, undefined, text)
    const plans = sample.plan()
    const before = structuredClone(jobs())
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
      assert.deepEqual(
        turn.intents.map((i: { type: string }) => i.type),
        plans.filter((p) => p.intent.type !== 'unknown').map((p) => p.intent.type),
        text,
      )
    }
    assert.deepEqual(jobs(), before)
    return plans
  }
  return { session, input, send, jobs, writes, replay }
}

async function aliases(t: TestContext) {
  const env = await environment(t)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  for (const [id, word, cap] of [
    ['back', '办理返款', 'order.refund'],
    ['adjust', '补差价', 'order.refund'],
    ['close', '关单', 'order.cancel'],
    ['voucher', 'credit', 'order.refund'],
  ]) {
    await env.admin.call('/rules', {
      ...base,
      id,
      type: 'custom.' + id,
      name: word,
      keywords: [word],
      capabilityId: cap,
    })
  }
  return env
}

test('混合意图只引用原写审批，独立任务继续运行，历史和分支保留完整顺序', async (t) => {
  const env = await environment(t)
  for (const [phrase, read] of [
    ['查订单 ' + a + '，退款', 'order.query'],
    ['退款 ' + a + '，查物流', 'logistics.query'],
    ['退款 ' + a + '，再查下营业时间', 'knowledge.query'],
    ['退款 ' + a + '，查下保修政策', 'knowledge.query'],
    ['退款 ' + a + '，人工客服', 'human.transfer'],
    ['退款 ' + a + '，另一单查物流', ''],
    ['查物流 ' + b + '，退款 ' + a, 'logistics.query'],
  ]) {
    const { session, input, send, jobs, writes, replay } = await conversation(env)
    await send('退款 ' + a)
    const origin = input().id
    const [pending] = writes()
    await env.guest.call('/sessions/' + session().id + '/partial', { text: phrase })
    await send(phrase)
    assert.equal(input().caseInfo?.continuedFrom, origin, phrase)
    assert.deepEqual(
      writes().map((j) => j.id),
      [pending.id],
    )
    assert.equal(writes()[0].attempts, 0)
    const plans = await replay()
    assert.deepEqual(
      plans.flatMap((p) => p.calls.map((c) => c.id)),
      read ? [read] : [],
      phrase,
    )
    assert.deepEqual(
      jobs()
        .slice(1)
        .map((j) => j.capabilityId),
      read ? [read] : [],
      phrase,
    )
    if (read === 'logistics.query' && phrase.includes(b)) assert.equal(jobs()[1].input.orderId, b)
    assert.match(session().messages.at(-1)!.text, /SC20260518.*审批/)
  }
})

test('跨单重复写的原审批在重启后仍能撤回，后续查询不重派或借用其订单号', async (t) => {
  const env = await environment(t)
  const { send, writes, jobs, replay } = await conversation(env)
  await send('申请退款 ' + a)
  const id = writes()[0].id
  await env.reopenWorkspace()
  await send('查物流 ' + b + '，申请退款 ' + a)
  await replay()
  await send('取消订单')
  assert.equal(writes().length, 1)
  await send('不要退款 ' + a)
  assert.equal(writes()[0].status, 'cancelled')
  await env.admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.equal(jobs().find((j) => j.capabilityId === 'logistics.query')?.status, 'completed')
  await send('继续退款 ' + a)
  assert.equal(writes().length, 1)
  await send('重新申请退款 ' + b)
  assert.equal(writes().at(-1)?.input.orderId, b)
})

test('明确分句的单写与独立查询各用自己的订单和 DSL 条件，旧审批错配失败', async (t) => {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  flow.nodes.find((n) => n.id === 'if')!.value = 'text=退款'
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const read = '查订单 ' + a,
    write = '申请退款 ' + b
  const text = read + '，' + write
  const preview = planPreview(env.store.state, 'mia', text)
  assert.deepEqual(
    preview.traces.map((trace) => trace.conditions[0].branch),
    ['yes', 'no'],
  )
  for (const wrong of [true, false]) {
    const { send, jobs, writes, replay } = await conversation(env)
    await send(text)
    const before = structuredClone(env.store.state.orders)
    await replay()
    assert.deepEqual(
      jobs().map((j) => [j.input.text, j.input.orderId, j.status]),
      [
        [write, b, 'waiting_approval'],
        [read, a, 'completed'],
      ],
    )
    const [job] = writes()
    if (wrong) job.input.text = text
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    assert.equal(writes()[0].attempts, wrong ? 0 : 1)
    assert.equal(writes()[0].status, wrong ? 'failed' : 'completed')
    if (wrong) assert.deepEqual(env.store.state.orders, before)
    else
      assert.deepEqual(
        env.store.state.orders?.map((o) => o.status),
        ['未发货', '已退款'],
      )
  }
})

test('拒绝和状态查询不掩盖明确独立的写操作，缺少归属、条件跨单或多个写动作先澄清', async (t) => {
  const env = await environment(t)
  const { send, jobs, replay, writes, session } = await conversation(env)
  await send('申请退款 ' + a)
  await send('不要退款 ' + a + '，查退款进度 ' + b + '，取消订单 ' + a)
  assert.match(session().messages.at(-1)!.text, /已撤回.*SC20260518.*退款/)
  await replay()
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.input.orderId, j.status]),
    [
      ['order.refund', a, 'cancelled'],
      ['order.cancel', a, 'waiting_approval'],
    ],
  )
  const inquiry = session().intents.at(-1)!
  assert.deepEqual(
    [inquiry.type, inquiry.inquiryFor, inquiry.entities.orderId, inquiry.inquiryResult, inquiry.status],
    ['order.query', 'order.refund', b, 'not_found', 'completed'],
  )
  assert.match(session().messages.at(-1)!.text, /没有找到订单 SC20260519 的退款记录/)
  assert.doesNotMatch(session().messages.at(-1)!.text, /已发货|包裹/)
  await env.admin.call('/tasks/' + writes()[1].id + '/approve', {})
  assert.equal(writes()[1].status, 'completed')
  for (const phrase of [
    '取消订单 ' + a + '，' + b,
    '退款 ' + a + '，取消订单 ' + b,
    '查订单 ' + a + '，没发货就取消订单 ' + b,
    '查订单 ' + a + '，还有一笔订单申请退款',
    '查订单 ' + a + '，退款的不是这单',
  ]) {
    const sample = await conversation(env)
    await sample.send(phrase)
    await sample.replay()
    assert.deepEqual(sample.writes(), [], phrase)
  }
})

test('别名的询问、否定和待办放弃均不能触发新审批，实际订单不变', async (t) => {
  const env = await aliases(t)
  const before = structuredClone(env.store.state.orders)
  for (const phrase of [
    '没收到退款 ' + a,
    '帮忙查下退款是否到账 ' + a,
    '为什么我的订单被取消了 ' + a,
    'Where is my refund ' + a + '?',
    'Please do not issue a refund ' + a,
    '我没有让你取消订单 ' + a,
    '不要帮我办退款 ' + a,
    '办理返款 ' + a + ' 进度怎么样',
    '我想知道订单 ' + a + ' 有没有关单',
    '查一下 ' + a + ' 的补差价状态',
    a + ' 补差价了吗',
    '我想了解补差价政策 ' + a,
    'Please do not issue a credit ' + a,
    'No need for credit ' + a,
    'Where is my credit for ' + a + '?',
  ]) {
    const { send, writes, replay } = await conversation(env)
    assert.ok(
      !planPreview(env.store.state, 'mia', phrase).traces.some((t) =>
        t.calls.some((c) => isOrderWrite(c.id)),
      ),
      phrase,
    )
    await send(phrase)
    await replay()
    assert.deepEqual(writes(), [], phrase)
  }
  const { send, writes, replay } = await conversation(env)
  for (const text of ['补差价', '不要', '营业时间', a]) await send(text)
  await replay()
  assert.deepEqual(writes(), [])
  assert.deepEqual(env.store.state.orders, before)
})

test('多个别名共用能力仍分别定位，否定后改口不重建已有审批', async (t) => {
  const env = await aliases(t)
  for (const [phrase, states] of [
    ['不是要补差价 ' + a + '，是要办理返款 ' + a, ['waiting_approval', 'cancelled']],
    ['补差价 ' + a + ' 不用了', ['waiting_approval', 'cancelled']],
    [a + ' 的补差价不要办了', ['waiting_approval', 'cancelled']],
    ['不要办理返款和补差价 ' + a, ['cancelled', 'cancelled']],
    ['不要补差价和办理返款 ' + a, ['cancelled', 'cancelled']],
  ] as const) {
    const { send, writes, replay } = await conversation(env)
    await send('办理返款 ' + a)
    await send('补差价 ' + a)
    await send(phrase)
    assert.deepEqual(
      writes().map((j) => j.status),
      states,
      phrase,
    )
    await replay()
  }
  const { send, writes } = await conversation(env)
  await send('申请退款 ' + a)
  await send('撤销退款申请 ' + a)
  assert.equal(writes()[0].status, 'cancelled')
})

test('多单后礼貌过渡不消除歧义，明确补号后才允许送审，旧任务零派发', async (t) => {
  const env = await environment(t)
  const dual = '查订单 ' + a + '，查物流 ' + b
  for (const filler of ['请问', '帮我', '麻烦你', '好，明白了', '我想咨询一下']) {
    const { send, writes, replay } = await conversation(env)
    for (const text of [dual, filler, '退款']) await send(text)
    await replay()
    assert.deepEqual(writes(), [], filler)
    await send(a)
    assert.deepEqual(
      writes().map((j) => j.input.orderId),
      [a],
    )
  }
  const { send, writes, input } = await conversation(env)
  for (const text of [dual, '帮我', '退款 ' + a]) await send(text)
  const [job] = writes()
  input().text = '退款'
  job.input.text = '退款'
  await env.reopenWorkspace()
  await env.admin.call('/tasks/' + job.id + '/approve', {})
  assert.equal(writes()[0].status, 'failed')
  assert.equal(writes()[0].attempts, 0)
})

test('重复原审批不是前置成功，不能为后继业务创建无主任务', async (t) => {
  const env = await environment(t)
  const logistics = env.store.state.rules.find((r) => r.type === 'logistics.query')!
  await env.admin.call('/rules', { ...logistics, parentId: 'order.refund' })
  const { send, jobs, replay } = await conversation(env)
  await send('申请退款 ' + a)
  const [original] = jobs()
  await send('申请退款 ' + a + '，查物流')
  const plans = await replay()
  assert.equal(plans.find((p) => p.intent.type === 'logistics.query')!.intent.status, 'blocked')
  assert.deepEqual(
    jobs().map((j) => j.id),
    [original.id],
  )
  await env.reopenWorkspace()
  await env.admin.call('/tasks/' + original.id + '/approve', {})
  assert.deepEqual(
    jobs().map((j) => [j.id, j.status, j.attempts]),
    [[original.id, 'completed', 1]],
  )
})
