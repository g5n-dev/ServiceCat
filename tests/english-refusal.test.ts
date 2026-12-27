import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planEvaluation } from '../server/evaluationContext.ts'
import { environment } from './httpFixture.ts'

const a = 'SC20260518'
const b = 'SC20260519'
const write = (id: string) => /^order\.(cancel|refund|address)$/.test(id)

async function chat(env: Awaited<ReturnType<typeof environment>>, channel = 'voice') {
  const { id } = await env.guest.call('/sessions', { channel }, 201)
  const session = () => env.store.getSession(id)!
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const writes = () => env.store.state.tasks.filter((j) => j.sessionId === id && write(j.capabilityId))
  async function noWrites() {
    const { text, id: messageId } = user()
    const origin = { kind: 'turn' as const, sessionId: id, messageId }
    const plans = planEvaluation(env.store.state, {
      id: 'turn',
      agentId: session().agentId,
      text,
      expected: 'unknown',
      origin,
    })
    const { original, branch } = await env.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(plans.flatMap((p) => p.calls.map((c) => c.id)).filter(write), [], text)
    for (const turn of [original, ...branch])
      assert.deepEqual(
        turn.jobs.filter((j: { capabilityId: string }) => write(j.capabilityId)),
        [],
        text,
      )
    assert.deepEqual(writes(), [], text)
  }
  return { send, session, user, writes, noWrites }
}

test('英文独立否定的转写变体阻止语音下一段被当成新授权，回放保持原文', async (t) => {
  const env = await environment(t)
  for (const text of [
    'Don’t.',
    "Don't.",
    'Dont',
    'Don t.',
    "Don 't.",
    'Do  not.',
    "Please don't.",
    "Please, don't.",
    "No, don't.",
    "I don't want to.",
    'Never.',
    'No.',
  ]) {
    const { send, user, noWrites } = await chat(env)
    await send(text)
    assert.equal(user().text, text)
    await send('cancel order ' + a)
    await noWrites()
  }
})

test('明确拒绝补号会关闭原请求，插问或多次报单号不会唤醒它', async (t) => {
  const env = await environment(t)
  for (const marker of ['Don’t.', "Don't.", "Please don't.", "I don't want to."]) {
    const { send, session, noWrites } = await chat(env)
    await send('取消订单')
    const pending = session().intents.at(-1)!
    assert.equal(pending.status, 'missing')
    await send(marker)
    assert.equal(pending.status, 'cancelled', marker)
    await send('营业时间')
    await send(a)
    await send(a)
    await noWrites()
  }
})

test('停顿和中英文混用的否定在预览、在线、正式评测与分支回放中一致', async (t) => {
  const env = await environment(t)
  for (const phrase of [
    "Don't, please refund",
    'Do  not. Please cancel order',
    'Don t. refund',
    "Don't 取消订单",
    'Do not 退款',
    '不要 cancel order',
    '不要 refund',
    '不要refund',
    '别cancel order',
    '不想refund',
    '请不要please refund',
    'Dont取消订单',
    'Dont立刻退款',
    'Dont替我取消订单',
    '不要，立刻退款',
    '请不要，替我取消订单',
    '不用麻烦refund',
    '不用麻烦退款',
    'Do not退款',
    "Don't请取消订单",
    "I don't want to取消订单",
    '请不要，请 refund',
    "I don't want to. refund",
    'Never. refund',
  ]) {
    const text = phrase + ' ' + a
    const { send, noWrites } = await chat(env)
    const { intents } = await env.admin.call('/preview', { agentId: 'mia', text })
    assert.deepEqual(
      intents.filter((i: { type: string }) => write(i.type)),
      [],
      text,
    )
    await send(text)
    await noWrites()
  }
})

test('英文否定只撤回对应审批，明确替代操作保留其自身订单和审批', async (t) => {
  const env = await environment(t)
  const { send, writes } = await chat(env)
  await send('refund ' + a)
  await send('refund ' + b)
  const text = "Don't refund " + a + ', please cancel order ' + b
  await send(text)
  assert.deepEqual(
    writes().map((j) => [j.capabilityId, j.input.orderId, j.status]),
    [
      ['order.cancel', b, 'waiting_approval'],
      ['order.refund', b, 'waiting_approval'],
      ['order.refund', a, 'cancelled'],
    ],
  )
  assert.ok(!String(writes()[0].input.text).includes(a))
  const id = writes()[0].id
  await env.reopenWorkspace()
  await env.admin.call('/tasks/' + id + '/approve', {})
  // The second fixture is already shipped. Its business rule runs only
  // if the approval passed the original-user-intent preflight.
  assert.equal(writes()[0].attempts, 1)
  assert.match(writes()[0].error!, /已发货/)
})

test('否定之后的明确确认，或独立新发起的文字请求仍可执行', async (t) => {
  const env = await environment(t)
  for (const [channel, command] of [
    ['voice', 'I confirm, cancel order ' + a],
    ['chat', 'refund ' + b],
  ]) {
    const { send, writes } = await chat(env, channel)
    await send('Don’t.')
    await send(command)
    const [job] = writes()
    assert.equal(job.status, 'waiting_approval')
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    assert.equal(writes()[0].status, 'completed')
  }
})

test('否定聚焦另一待补号请求时，不阻止仍有效的原请求经补号送审和执行', async (t) => {
  const env = await environment(t)
  const { send, writes } = await chat(env)
  for (const text of ['取消订单', '申请退款', "Don't.", '营业时间', a]) await send(text)
  const [job] = writes()
  assert.equal(job.capabilityId, 'order.cancel')
  assert.equal(job.status, 'waiting_approval')
  await env.reopenWorkspace()
  await env.admin.call('/tasks/' + job.id + '/approve', {})
  assert.equal(writes()[0].status, 'completed')
})

test('旧语音误派审批重启后再核原始分句、上一段与补号来源，拒绝后零派发', async (t) => {
  const env = await environment(t)
  const before = structuredClone(env.store.state.orders)
  for (const [mode, prior] of [
    ['same', []],
    ['previous', ['Don’t.']],
    ['previous', ["I don't want to."]],
    ['previous', ["Don't.", 'please']],
    ['previous', ['Do.', 'not.']],
    ['separated', ['Don’t.', '营业时间']],
    ['separated', ['营业时间', 'Don’t.', '营业时间']],
    ['separated', ['营业时间', 'Do.', 'not.', '营业时间']],
  ] as const) {
    const { send, user, session, writes } = await chat(env)
    if (mode === 'separated') await send('取消订单')
    const inputs = []
    for (const text of prior) {
      await send('营业时间')
      inputs.push({ message: user(), text })
    }
    await send(mode === 'separated' ? a : 'cancel order ' + a)
    const [job] = writes()
    assert.equal(job.status, 'waiting_approval', mode)
    if (mode === 'separated') assert.ok(session().intents.find((i) => i.id === job.intentId)?.resumesId)
    // Simulate journals from old versions where the positive job text lost
    // a negative clause or was resumed after an unrecognized refusal.
    if (mode === 'same') user().text = "Don't, please cancel order " + a
    for (const { message, text } of inputs) message.text = text
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const [blocked] = writes()
    assert.equal(blocked.status, 'failed', mode)
    assert.equal(blocked.attempts, 0)
    assert.match(blocked.error!, /拒绝|重新发起/)
    assert.ok(!env.store.state.events.some((e) => e.taskId === job.id && e.type === 'execution.dispatched'))
    assert.deepEqual(env.store.state.orders, before)
  }
})
