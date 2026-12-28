import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { isOrderWrite } from '../server/orderWritePolicy.ts'
import { environment } from './httpFixture.ts'

const before = 'SC20260518',
  sent = 'SC20260519'
const refund = 'Refund ' + sent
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
      id: 'multilingual',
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

test('英文撤回仅作用于匹配的待办，长插问后仍可撤回明确订单', async (t) => {
  const env = await environment(t)
  for (const phrase of [
    'Never mind.',
    'Cancel my earlier request.',
    'Please do not proceed with my request.',
    'I would like to withdraw the request I just made.',
    'Please stop the refund for ' + sent + '.',
    'I no longer need a refund for order ' + sent + '.',
    'Hold off on the refund.',
  ]) {
    const c = await start(env)
    await c.send(refund)
    if (phrase.includes(sent)) await c.send(...Array<string>(12).fill('营业时间'), '查订单 ' + before)
    await c.send(phrase)
    assert.deepEqual(
      c.writes().map((j) => [j.status, j.attempts]),
      [['cancelled', 0]],
      phrase,
    )
    await c.replay([])
    await c.approve(c.writes()[0].id, 400)
  }
  const c = await start(env)
  await c.send(refund, '查订单 ' + before, 'Please stop the refund for ' + before + '.')
  assert.deepEqual(
    c.writes().map((j) => j.status),
    ['waiting_approval'],
  )
})

test('前一笔的英文撤回需澄清，跨重启补号不撤另一笔', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund, 'Refund ' + before, 'Cancel previous one.')
  assert.deepEqual(
    c.writes().map((j) => j.status),
    ['waiting_approval', 'waiting_approval'],
  )
  await c.replay([])
  await env.reopenWorkspace()
  await c.send(sent)
  assert.deepEqual(
    c.writes().map((j) => j.status),
    ['cancelled', 'waiting_approval'],
  )
  await c.replay([])
})

test('中英混合未发货条件必须参与真实审批检查', async (t) => {
  const env = await environment(t)
  for (const clause of [
    'if 还没shipped',
    '如果not shipped',
    'if it never shipped',
    'only if not发货',
    'only when it has not yet been shipped',
    'if未发货',
  ]) {
    const c = await start(env)
    await c.send(refund + ' ' + clause)
    const [task] = c.writes()
    assert.equal(task?.input.shipping_status, 'not_shipped', clause)
    await c.replay(['order.refund'])
    await c.approve(task.id)
    assert.equal(c.writes()[0].status, 'failed')
    assert.equal(env.store.state.orders?.find((o) => o.id === sent)?.status, '已发货')
  }
})

test('英文限制、政策及进度咨询均不发起退款，明确请求仍进入审批', async (t) => {
  const env = await environment(t)
  for (const phrase of [
    refund + ' without a fee',
    refund + ' if shipped and free',
    refund + ' as long as it will not cost anything.',
    'Can I get a refund for order ' + sent + '?',
    'What is the refund policy for order ' + sent + '?',
    'Is my refund approved for ' + sent + '?',
    'Has my refund gone through for order ' + sent + '?',
  ]) {
    const c = await start(env)
    await c.send(phrase)
    assert.deepEqual(c.writes(), [], phrase)
  }
  for (const phrase of [
    'Please refund ',
    'I would like to request a refund for order ',
    'Can you please refund ',
  ]) {
    const c = await start(env)
    await c.send(phrase + sent)
    assert.equal(c.writes()[0]?.status, 'waiting_approval', phrase)
    await c.replay(['order.refund'])
  }
})

test('英文否定撤回要保留原审批，明确拒绝补号后不能重新派发', async (t) => {
  const env = await environment(t)
  const c = await start(env)
  await c.send(refund)
  for (const question of [
    'What is required to cancel my refund for ' + sent + '?',
    'How can I withdraw my request for a refund on order ' + sent + '?',
  ]) {
    await c.send(question)
    assert.deepEqual(
      c.writes().map((j) => j.status),
      ['waiting_approval'],
      question,
    )
    assert.equal(c.jobs().at(-1)?.capabilityId, 'knowledge.query')
  }
  await c.send("Don't cancel my refund for " + sent + '.', 'Do not stop my refund.')
  assert.deepEqual(
    c.writes().map((j) => j.status),
    ['waiting_approval'],
  )
  await c.replay([])
  for (const phrase of ['Never mind.', 'Cancel my earlier request.', 'Hold off.']) {
    const pending = await start(env)
    await pending.send('Refund', phrase, sent)
    assert.deepEqual(pending.writes(), [], phrase)
  }
})

test('已有条件退款时插问另一笔，英文代词不能指定无条件的新退款', async (t) => {
  const env = await environment(t)
  for (const phrase of ['Refund it.', 'Refund that one.']) {
    const c = await start(env)
    await c.send(refund + ' only if it has not shipped yet.', '查订单 ' + before, phrase)
    assert.deepEqual(
      c.writes().map((j) => j.input.shipping_status),
      ['not_shipped'],
      phrase,
    )
    await c.replay([])
  }
})
