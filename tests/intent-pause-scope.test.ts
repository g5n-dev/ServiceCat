import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { capabilityId, fixture, orderId as a, other as b } from './connectorFixture.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'

const x = '退款 ' + a
const y = '退款 ' + b
const question = '先等等，之前那笔还算吗？'
type Setup = Awaited<ReturnType<typeof fixture>>
async function voice({ env, admin, guest }: Setup) {
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const base = '/sessions/' + id
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const reply = () => session().messages.at(-1)!.text
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
  const writes = () => jobs().filter((j) => j.capabilityId === capabilityId)
  const status = (order: string) => writes().find((j) => j.input.orderId === order)?.status
  const send = async (...turns: string[]) => {
    for (const text of turns) await guest.call(base + '/messages', { text })
  }
  async function speak(text: string) {
    const speechId = randomUUID()
    const preview = { text: text.slice(0, -1), speechId }
    const prior = structuredClone(jobs())
    await admin.call(base + '/partial', preview)
    assert.deepEqual(jobs(), prior)
    await admin.call(base + '/speech', { text, partial: false })
    await guest.call(base + '/messages', { text, clientMessageId: speechId })
    const final = structuredClone(jobs())
    await admin.call(base + '/partial', preview)
    assert.deepEqual(jobs(), final)
    assert.equal(user().text, text)
  }
  async function replay() {
    const { id: messageId, text } = user()
    const before = structuredClone({ jobs: jobs(), orders: env.store.state.orders, session: session() })
    const prepared = prepareEvaluations(env.store.state)({
      id: 'hold',
      text,
      expected: 'unknown',
      agentId: session().agentId,
      origin: { kind: 'turn', sessionId: id, messageId },
    })
    assert.equal(prepared.contextError, undefined)
    const plans = prepared.plan()
    assert.ok(
      plans.every((p) => p.calls.every((c) => c.id === 'order.query')),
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
      plans.flatMap((p) => p.calls.map((c) => c.id)),
    )
    assert.deepEqual({ jobs: jobs(), orders: env.store.state.orders, session: session() }, before)
    return plans[0].intent
  }
  return { send, speak, replay, user, reply, writes, status, session }
}

test('唯一待审的明确停办跨插问与语音分段生效，重启后旧审批无法触发模拟仓库投递', async (t) => {
  const ctx = await fixture(t)
  const stale = []
  for (const turns of [
    ['别再办了'],
    ['营业时间', '算了，这笔先别办了'],
    ['别再', '办了'],
    ['别', '再办了'],
    ['先别办，等一下我再说'],
    ['先等等，不要执行'],
  ]) {
    const v = await voice(ctx)
    await v.send(x)
    for (const text of turns) await v.speak(text)
    assert.equal(v.status(a), 'cancelled', turns.join('→'))
    assert.match(v.reply(), /已撤回.*SC20260518/)
    stale.push(v.writes()[0].id)
    await v.replay()
  }
  await ctx.env.reopenWorkspace()
  for (const id of stale) await ctx.admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.equal(ctx.traffic.length, 0)
})

test('双申请停办先澄清，知识插问和语音纠正后仅撤回明确单号，其余审批仍可模拟仓库投递', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(x, y, '你们几点营业？')
  await v.speak('别再办了')
  assert.match(v.reply(), /撤回.*订单号/)
  assert.equal(v.user().caseInfo?.orderClarification?.kind, 'withdraw')
  assert.ok(v.writes().every((j) => j.status === 'waiting_approval'))
  await v.replay()
  await v.send('营业时间')
  await ctx.env.reopenWorkspace()
  await v.speak('我说的是 SC 20260518')
  assert.equal(v.status(a), 'cancelled')
  assert.equal(v.status(b), 'waiting_approval')
  await v.replay()
  for (const job of v.writes())
    await ctx.admin.call('/tasks/' + job.id + '/approve', {}, job.input.orderId === a ? 400 : 200)
  for (let n = 0; n < 150 && v.status(b) !== 'completed'; n++) await delay(20)
  assert.equal(v.status(b), 'completed')
  assert.deepEqual(
    ctx.traffic.map((e) => e.body.orderId),
    [b],
  )
})

test('停办与保留分句分别绑定单号，残缺、冲突与其他订单都不能误撤原审批', async (t) => {
  const ctx = await fixture(t)
  for (const text of [a + ' 别再办了，' + b + ' 保留', '保留 ' + b + '，' + a + ' 别再办了']) {
    const v = await voice(ctx)
    await v.send(x, y, text)
    assert.equal(v.status(a), 'cancelled')
    assert.equal(v.status(b), 'waiting_approval')
    await v.replay()
  }
  for (const text of [
    '别再办了 SC 2026 0518',
    '保留 ' + a + '，' + a + ' 别再办了',
    '别再办了 SC20260520',
    '别再办了，保留原申请',
    '别再办一遍',
    '别重复办了',
    '别说了',
  ]) {
    const v = await voice(ctx)
    await v.send(x, y, text)
    assert.ok(
      v.writes().every((j) => j.status === 'waiting_approval'),
      text,
    )
    assert.equal(v.writes().length, 2)
  }
  assert.equal(ctx.traffic.length, 0)
})

test('停办、暂停问句或仅防重关闭未提交槽位，后续裸号不授权；重报明确申请后只建一笔', async (t) => {
  const ctx = await fixture(t)
  for (const text of ['别再办了', '先别办了', '别再办一次了', '先等等', question]) {
    const v = await voice(ctx)
    await v.send('申请退款', '营业时间', text, a)
    assert.deepEqual(v.writes(), [], text)
    await v.replay()
    await v.send('我确认重新申请退款 ' + a)
    assert.equal(v.status(a), 'waiting_approval')
    assert.equal(v.writes().length, 1)
  }
  assert.equal(ctx.traffic.length, 0)
})

test('问原申请是否有效仅走授权查询，澄清补号不得撤回，禁用查单后不披露状态', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(x, y, '营业时间', question)
  assert.match(v.reply(), /订单号/)
  assert.equal(v.user().caseInfo?.orderClarification?.kind, 'order')
  await ctx.env.reopenWorkspace()
  await v.speak('不是，是 ' + a)
  const query = v.session().intents.find((i) => i.messageId === v.user().id)!
  assert.equal(query.inquiryFor, 'order.refund', v.reply())
  assert.equal(query.entities.orderId, a)
  assert.match(v.reply(), /审批/)
  assert.equal((await v.replay()).inquiryFor, 'order.refund')
  assert.ok(v.writes().every((j) => j.status === 'waiting_approval'))
  const other = await voice(ctx)
  await other.send(x, '别再办一次了')
  assert.match(other.reply(), /没有重复提交.*等待审批/)
  const agent = ctx.env.store.state.agents[0]
  await ctx.admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((c) => c !== 'order.query'),
  })
  await other.send(question)
  assert.doesNotMatch(other.reply(), /等待审批|待审批|已执行/)
  assert.equal(other.status(a), 'waiting_approval')
  assert.equal(ctx.traffic.length, 0)
})

test('同单退款与撤单审批不能互相代替，点名取消申请仅撤回撤单', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(x, '取消订单 ' + a, '营业时间')
  const before = () => v.session().intents.find((i) => i.type === 'order.cancel')!
  assert.equal(before().status, 'waiting_approval')
  await v.send('别再办了')
  assert.match(v.reply(), /撤回.*订单号/)
  assert.equal(before().status, 'waiting_approval')
  assert.equal(v.status(a), 'waiting_approval')
  await v.send('刚才的取消申请不要再办了')
  assert.equal(before().status, 'cancelled')
  assert.equal(v.status(a), 'waiting_approval')
  await v.replay()
  assert.equal(ctx.traffic.length, 0)
})

test('取消订单紧跟单号仍是撤单操作名称，后置停办仅撤销对应审批', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(x, '取消订单 ' + a, '取消订单 ' + a + ' 不要再办了')
  assert.equal(v.session().intents.find((i) => i.type === 'order.cancel')?.status, 'cancelled')
  assert.equal(v.status(a), 'waiting_approval')
  await v.replay()
  assert.equal(ctx.traffic.length, 0)
})

test('停办、保留和暂停不充当结果查询，失去查询权限后不披露已执行回执', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(y)
  await ctx.admin.call('/tasks/' + v.writes()[0].id + '/approve', {})
  for (let n = 0; n < 150 && v.status(b) !== 'completed'; n++) await delay(20)
  assert.equal(v.status(b), 'completed')
  const agent = ctx.env.store.state.agents[0]
  await ctx.admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((c) => c !== 'order.query'),
  })
  for (const text of ['别再办一次了', '先等等', '别再办了']) {
    await v.send(text)
    assert.match(v.reply(), /没有撤回或重复提交.*查询办理结果/)
    assert.doesNotMatch(v.reply(), /已执行|已退款|已撤回/)
  }
  assert.equal(ctx.traffic.length, 1)
})

test('撤回澄清期间一笔已批，点名询问原申请有效性只读取该笔回执', async (t) => {
  const ctx = await fixture(t)
  const v = await voice(ctx)
  await v.send(x, y, '别再办了')
  assert.equal(v.user().caseInfo?.orderClarification?.kind, 'withdraw')
  const selected = v.writes().find((j) => j.input.orderId === b)!
  await ctx.admin.call('/tasks/' + selected.id + '/approve', {})
  for (let n = 0; n < 150 && v.status(b) !== 'completed'; n++) await delay(20)
  assert.equal(v.status(b), 'completed')
  await v.speak(b + ' 的申请还算吗？')
  const read = v.session().intents.find((i) => i.messageId === v.user().id)!
  assert.equal(read?.inquiryFor, 'order.refund', v.reply())
  assert.equal(read.entities.orderId, b)
  assert.equal(read.inquiryIntentId, selected.intentId)
  assert.match(v.reply(), /SC20260519.*退款/)
  assert.equal(v.status(a), 'waiting_approval')
  assert.equal(v.status(b), 'completed')
  assert.equal((await v.replay()).inquiryFor, 'order.refund')
  assert.deepEqual(
    ctx.traffic.map((e) => e.body.orderId),
    [b],
  )
})
