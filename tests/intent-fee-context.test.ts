import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { fixture, good, capabilityId, orderId as a, other as b } from './connectorFixture.ts'

const refund = '退款 ' + a
async function scenario({ env, guest, admin }: Awaited<ReturnType<typeof fixture>>) {
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const base = '/sessions/' + id
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const reply = () => session().messages.at(-1)!.text
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
  const writes = () =>
    jobs().filter(
      (j) => j.capabilityId === capabilityId || !!j.orderOperation || j.capabilityId === 'order.cancel',
    )
  const send = async (...turns: string[]) => {
    for (const text of turns) await guest.call(base + '/messages', { text })
  }
  const speak = async (text: string) => {
    const speechId = randomUUID()
    const partial = { text: text.slice(0, -1), speechId }
    const original = structuredClone(jobs())
    await admin.call(base + '/partial', partial)
    assert.deepEqual(jobs(), original)
    await admin.call(base + '/speech', { text, partial: false })
    await guest.call(base + '/messages', { text, clientMessageId: speechId })
    const changed = structuredClone(jobs())
    await admin.call(base + '/partial', partial)
    assert.deepEqual(jobs(), changed)
  }
  const replay = async () => {
    const { id: messageId, text } = user()
    const before = structuredClone({ jobs: jobs(), session: session(), orders: env.store.state.orders })
    const input = prepareEvaluations(env.store.state)({
      id: 'fee',
      text,
      expected: 'unknown',
      agentId: session().agentId,
      origin: { kind: 'turn', sessionId: id, messageId },
    })
    assert.equal(input.contextError, undefined)
    const calls = input.plan().flatMap((p) => p.calls.map((c) => c.id))
    assert.ok(
      calls.every((c) => c === 'knowledge.query' || c === 'order.query'),
      text,
    )
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    assert.deepEqual(
      original.jobs.map((j: { capabilityId: string }) => j.capabilityId),
      calls,
      text,
    )
    assert.deepEqual({ jobs: jobs(), session: session(), orders: env.store.state.orders }, before)
  }
  return { send, speak, replay, reply, user, jobs, writes }
}

test('先确认、先查费用、只询价和“不能办”使未批准申请失效，重启后旧审批不再投递', async (t) => {
  const ctx = await fixture(t)
  const ids = []
  for (const [i, phrase] of [
    '我还在考虑',
    '我先考虑一下',
    '先确认一下',
    '先查费用',
    '先帮我查费用',
    '先查下费用再办',
    '先确认费用再办',
    '请先告诉我费用好吗',
    '先让我确认再提交',
    '我只想询价',
    '只是想问一下手续费',
    '不能办',
    '还不能办理',
    'Please check the fees first.',
  ].entries()) {
    const v = await scenario(ctx)
    await v.send(['办理返款 ', '退款 ', '取消订单 '][i % 3] + a)
    const old = v.writes()[0]
    assert.equal(old.status, 'waiting_approval')
    await v.send(phrase)
    assert.deepEqual([old.status, old.attempts], ['cancelled', 0], phrase)
    ids.push(old.id)
    assert.match(v.reply(), /撤回/, phrase)
    await v.replay()
  }
  await ctx.env.reopenWorkspace()
  for (const id of ids) await ctx.admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.deepEqual(ctx.traffic, [])
})

test('补号前改为问费用、问可办性或暂不授权，裸号和隔轮补号不再触发变更', async (t) => {
  const ctx = await fixture(t)
  for (const phrase of [
    '先确认一下',
    '我再考虑一下',
    '不能办',
    '先查费用',
    '需要手续费吗？',
    '是否收费？',
    '能办吗？',
    '只询价',
    '先别着急',
  ]) {
    const v = await scenario(ctx)
    await v.send('办理返款', phrase)
    if (phrase === '是否收费？') await ctx.env.reopenWorkspace()
    await v.send(a, '查物流 ' + b, a)
    assert.deepEqual(v.writes(), [], phrase)
    await v.replay()
  }
  const v = await scenario(ctx)
  await v.send('退款', '是否收费？', '确认办理退款 ' + a)
  assert.equal(v.writes().length, 1)
  assert.equal(v.writes()[0].status, 'waiting_approval')
  assert.deepEqual(ctx.traffic, [])
})

test('已提交申请的费用与可办性问句保留待审，独立咨询不能充当审批或撤回', async (t) => {
  const ctx = await fixture(t)
  ctx.response.body = good
  for (const text of [
    '还要不要收服务费',
    '如果退款，需要多少费用？',
    '如果我想撤回退款申请，要手续费吗？',
    '收不收费？',
    '是否收费？',
    '能办吗？',
    '不能办吗？',
    '需要手续费吗？',
    '能申请吗？',
    'Are there any fees?',
  ]) {
    const v = await scenario(ctx)
    await v.send(refund, text)
    assert.equal(v.writes().length, 1)
    assert.equal(v.writes()[0].status, 'waiting_approval', text)
    assert.equal(v.jobs()[0].capabilityId, 'knowledge.query', text)
    await v.replay()
  }
  const keep = await ctx.open()
  await keep.send(refund)
  await keep.send('需要手续费吗？')
  assert.equal((await keep.approve()).status, 'completed')
  assert.equal(ctx.traffic.length, 1)
})

test('短暂停顿明确告知审批未暂停，插问后含糊答复不撤销之前的审批', async (t) => {
  const ctx = await fixture(t)
  for (const text of ['等等', '先等等', '先别着急']) {
    const v = await scenario(ctx)
    await v.send(refund, text)
    assert.match(v.reply(), /仍在等待审批.*未暂停.*未撤回/)
    assert.equal(v.writes()[0].status, 'waiting_approval')
    await v.replay()
  }
  for (const text of ['先不用了', '不用了', '先确认一下', '我还在考虑', '先查费用']) {
    const v = await scenario(ctx)
    await v.send(refund, '查物流 ' + b, text)
    assert.equal(v.writes()[0].status, 'waiting_approval', text)
    assert.match(v.reply(), /没有撤回.*完整订单号/)
    await v.replay()
  }
  assert.deepEqual(ctx.traffic, [])
})

test('仅拼接语音限制短片段，防止半句误撤和重启后带出旧槽位', async (t) => {
  const ctx = await fixture(t)
  for (const [start, end] of [
    ['先查', '费用。'],
    ['我还在', '考虑。'],
    ['先确', '认一下。'],
    ['不能', '办。'],
    ['我只想', '询价。'],
  ]) {
    const v = await scenario(ctx)
    await v.send(refund)
    await v.speak(start)
    assert.equal(v.writes()[0].status, 'waiting_approval', start)
    if (start === '先查') await ctx.env.reopenWorkspace()
    await v.speak(end)
    assert.equal(v.writes()[0].status, 'cancelled', start + end)
    await v.replay()
  }
  const v = await scenario(ctx)
  await v.send(refund, '先别', '着急')
  assert.equal(v.writes()[0].status, 'waiting_approval')
  assert.match(v.reply(), /未暂停/)
  assert.deepEqual(ctx.traffic, [])
})

test('先决费用带单号时只匹配明确订单，错单与同单其他操作不受影响', async (t) => {
  const ctx = await fixture(t)
  const v = await scenario(ctx)
  await v.send(refund, '取消订单 ' + a, '先查费用 ' + b)
  assert.ok(v.writes().every((j) => j.status === 'waiting_approval'))
  await v.send(refund + ' 先查费用')
  assert.equal(v.writes().find((j) => j.capabilityId === capabilityId)?.status, 'cancelled')
  assert.equal(v.writes().find((j) => j.capabilityId === 'order.cancel')?.status, 'waiting_approval')
  await v.replay()
  assert.deepEqual(ctx.traffic, [])
})
