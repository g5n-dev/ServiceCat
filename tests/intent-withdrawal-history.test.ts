import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../shared.ts'
import { fixture, good, orderId as a, other as b, capabilityId } from './connectorFixture.ts'

const ask = '撤回上一笔退款申请'
async function historical(t: TestContext, failed = false) {
  const f = await fixture(t)
  const v = await f.open()
  await v.send()
  const id = v.current().id
  const path = '/tasks/' + id
  if (!failed) await v.send('退款 ' + b)
  await v.send(ask)
  if (failed) {
    f.response.body = { ...good, success: false, status: 'rejected' }
    assert.equal((await v.approve()).status, 'failed')
  }
  // Import the shape written by the old parser. The separate upgrade
  // harness also exercises a real older copy opening the same SQLite DB.
  const s = v.session()
  const question = s.messages.findLast((m) => m.role === 'user')!
  delete question.caseInfo!.orderClarification!.sourceId
  const messageId = randomUUID(),
    createdAt = Date.now()
  s.messages.push({ id: messageId, role: 'user', text: '请撤回 ' + a, createdAt, caseInfo: {} })
  s.intents.push({
    id: randomUUID(),
    messageId,
    createdAt,
    status: 'unknown',
    type: 'unknown',
    risk: 'low',
    confidence: 0,
    revision: 1,
    entities: {},
  })
  f.env.store.save(true)
  await f.env.reopenWorkspace()
  const job = () => v.jobs().find((j) => j.id === id)!
  const row = async (client = f.admin): Promise<Task> =>
    (await client.call('/state')).tasks.find((j: Task) => j.id === id)
  const snapshot = await row()
  assert.equal(snapshot.withdrawalChoice?.unrecognized, true)
  assert.ok(snapshot.withdrawalChoiceVersion)
  const prior = { withdrawalChoiceId: snapshot.withdrawalChoiceVersion }
  return { ...f, ...v, path, job, row, prior, origin: question.id, answer: { messageId, at: createdAt } }
}

test('旧回复必须可核对，省略版本或陈旧确认均不投递，管理员和运营读取同一对原话', async (t) => {
  const h = await historical(t)
  const operator = await h.env.account('operator')
  const job = await h.row()
  assert.equal(job.withdrawalChoice?.messageId, h.origin)
  assert.deepEqual(job.withdrawalChoice?.answer, h.answer)
  assert.deepEqual((await h.row(operator)).withdrawalChoice, job.withdrawalChoice)
  for (const reader of [h.guest, await h.env.account('agent')])
    assert.doesNotMatch(JSON.stringify(await reader.call('/state')), /withdrawalChoice|retainedWithdrawal/)
  assert.equal(h.job().withdrawalChoice, undefined)
  const approve = h.path + '/approve'
  for (const body of [{}, { withdrawalChoiceId: null }, { withdrawalChoiceId: 'review:other' }])
    await h.admin.call(approve, body, 409)
  assert.equal(h.traffic.length, 0)
  h.response.body = good
  await h.admin.call(approve, h.prior)
  for (let i = 0; i < 300 && h.job().status !== 'completed'; i++) await delay(20)
  assert.equal(h.job().status, 'completed')
  assert.deepEqual(
    h.traffic.map((e) => e.body.orderId),
    [a],
  )
})

test('未知补号后查询、跨单保留和裸号不解除核实，明确改口只保留原申请，关闭版本跨重启有效', async (t) => {
  const h = await historical(t)
  for (const word of ['营业时间', a + ' 的退款进度', '保留 ' + b + ' 的退款申请', a]) {
    await h.send(word)
    assert.ok((await h.row()).withdrawalChoice?.unrecognized, word)
    assert.equal(h.job().status, 'waiting_approval')
  }
  const waiting = { withdrawalChoiceId: (await h.row()).withdrawalChoiceVersion }
  await h.send('我不撤回 ' + a + ' 的退款申请了，请保留原申请')
  assert.match(h.session().messages.at(-1)!.text, /保留原申请/)
  await h.env.reopenWorkspace()
  const fresh = await h.row()
  assert.equal(fresh.withdrawalChoice, undefined)
  assert.ok(fresh.withdrawalChoiceVersion)
  assert.notEqual(fresh.withdrawalChoiceVersion, waiting.withdrawalChoiceId)
  await h.admin.call(h.path + '/approve', waiting, 409)
  await h.admin.call(h.path + '/approve', h.prior, 409)
  assert.equal(h.jobs().filter((j) => j.capabilityId === capabilityId).length, 2)
  assert.equal(h.traffic.length, 0)
  h.response.body = good
  await h.admin.call(h.path + '/approve', { withdrawalChoiceId: fresh.withdrawalChoiceVersion })
  for (let i = 0; i < 300 && h.job().status !== 'completed'; i++) await delay(20)
  assert.equal(h.job().status, 'completed')
  assert.deepEqual(
    h.traffic.map((e) => e.body.orderId),
    [a],
  )
})

test('旧回复未识别，再次点名只撤回该申请，其他订单仍可办理', async (t) => {
  const h = await historical(t)
  await h.send('请撤回 ' + a)
  assert.equal(h.job().status, 'cancelled')
  assert.equal(
    h.job().withdrawalRequest?.messageId,
    h.session().messages.findLast((m) => m.role === 'user')?.id,
  )
  assert.equal(h.jobs().find((j) => j.input.orderId === b)?.status, 'waiting_approval')
  await h.admin.call(h.path + '/approve', h.prior, 409)
  assert.equal(h.traffic.length, 0)
})

test('外部明确失败后再撤回，保留原失败与尝试次数，重开也不能重试', async (t) => {
  const h = await historical(t, true)
  const failure = h.job().error
  assert.equal(h.job().safe, true)
  assert.equal(h.traffic.length, 1)
  await h.admin.call(h.path + '/retry', {}, 409)
  await h.send('请撤回 ' + a)
  assert.match(h.session().messages.at(-1)!.text, /不会重试/)
  await h.env.reopenWorkspace()
  assert.equal(h.job().status, 'failed')
  assert.equal(h.job().attempts, 1)
  assert.equal(h.job().error, failure)
  assert.ok(h.job().withdrawalRequest)
  await h.admin.call(h.path + '/retry', h.prior, 409)
  await h.admin.call(h.path + '/retry', { withdrawalChoiceId: null }, 400)
  assert.equal(h.traffic.length, 1)
})

test('两笔相反指令按完整分句独立确认，先保留与先撤回结果一致', async (t) => {
  const { open, traffic, admin, response } = await fixture(t)
  response.body = good
  const ids: string[] = []
  for (const text of [
    '不要撤回 ' + a + '，请撤回 ' + b,
    a + ' 我不撤，' + b + ' 照常撤回',
    '我不想撤回退款申请 ' + a + '，请撤回 ' + b + ' 的退款',
    '不要撤回退款申请 ' + a + '；撤回退款申请 ' + b,
    a + ' 的退款申请不要撤回，请撤回 ' + b + ' 的退款申请',
    '请撤回 ' + b + ' 的退款申请，不要撤回 ' + a + ' 的退款申请',
    '我不想撤回 ' + a + '，我想撤回的是 ' + b,
    '我说的是 ' + b + ' 不是 ' + a,
    a + ' 不要动，请帮我撤回 ' + b,
    b + ' 的退款撤回，' + a + ' 退款保留',
  ]) {
    const v = await open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    await v.send(text)
    assert.equal(v.jobs().length, 2, text)
    const keep = v.jobs().find((j) => j.input.orderId === a)!
    const drop = v.jobs().find((j) => j.input.orderId === b)!
    assert.equal(drop.status, 'cancelled', text)
    assert.equal(keep.status, 'waiting_approval', text)
    assert.equal(drop.attempts, 0, text)
    assert.equal(
      drop.withdrawalRequest?.messageId,
      v.session().messages.findLast((m) => m.role === 'user')?.id,
    )
    ids.push(keep.id)
  }
  assert.equal(traffic.length, 0)
  for (const id of ids) await admin.call('/tasks/' + id + '/approve', {})
  for (let n = 0; n < 300 && traffic.length < ids.length; n++) await delay(20)
  assert.deepEqual(
    traffic.map((e) => e.body.orderId),
    ids.map(() => a),
  )
  assert.deepEqual(new Set(traffic.map((e) => e.key)), new Set(ids))
})

test('同号冲突、双否、条件问句和截断单号都不能撤回原申请', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of [
    '请撤回 ' + a + '，保留 ' + a,
    '两笔都不撤',
    '不要撤回 ' + a + '，也不要撤回 ' + b,
    '请撤回 SC2026，不是 ' + a,
    '假如我撤回 ' + a + '，' + b + ' 能保留吗？',
    '怎么撤回 ' + a + ' 而不撤 ' + b + '？',
  ]) {
    const v = await open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    await v.send(text)
    const jobs = v.jobs().filter((j) => j.capabilityId === capabilityId)
    assert.equal(jobs.length, 2, text)
    assert.ok(
      jobs.every((j) => !j.withdrawalRequest && j.status === 'waiting_approval'),
      text,
    )
  }
  assert.equal(traffic.length, 0)
})

test('完整独立命令可以改为撤回另一业务，不能把该单号借给不带业务的短答', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const [text, expect] of [
    ['请保留 ' + a + ' 的退款申请，撤回 ' + b + ' 的取消订单申请', 'cancelled'],
    ['请保留 ' + a + ' 的退款申请，撤回 ' + b, 'waiting_approval'],
  ] as const) {
    const v = await open()
    await v.send()
    await v.send('申请取消订单 ' + b)
    await v.send(ask)
    await v.send(text)
    assert.equal(v.current().status, 'waiting_approval')
    assert.equal(v.jobs().find((j) => j.capabilityId === 'order.cancel')?.status, expect, text)
  }
  assert.equal(traffic.length, 0)
})

test('旧核实与新撤单同号竞争，裸指令需澄清，明确另一业务不能清除旧核实', async (t) => {
  const h = await historical(t)
  await h.send('申请取消订单 ' + a)
  const peer = () => h.jobs().find((j) => j.capabilityId === 'order.cancel')!
  for (const text of ['我不撤了', '请撤回 ' + a, '保留 ' + a + ' 的取消订单申请']) {
    await h.send(text)
    assert.ok((await h.row()).withdrawalChoice?.unrecognized, text)
    assert.equal(h.job().status, 'waiting_approval', text)
    assert.equal(peer().status, 'waiting_approval', text)
  }
  await h.send('撤回 ' + a + ' 的取消订单申请')
  assert.equal(peer().status, 'cancelled')
  assert.ok((await h.row()).withdrawalChoice?.unrecognized)
  await h.admin.call(h.path + '/approve', {}, 409)
  assert.equal(h.traffic.length, 0)
})

test('同号新撤单澄清优先于旧退款，短答、带业务重述和放弃均不得误动旧退款', async (t) => {
  const h = await historical(t)
  await h.send('申请取消订单 ' + a)
  const peer = () => h.jobs().find((j) => j.capabilityId === 'order.cancel')!
  const current = '撤回上一笔取消订单申请'
  await h.send(current)
  await h.send('我不撤了')
  assert.ok((await h.row()).withdrawalChoice?.unrecognized)
  assert.equal(peer().status, 'waiting_approval')
  await h.send(current)
  await h.send('请撤回 ' + a)
  assert.equal(peer().status, 'cancelled')
  assert.equal(h.job().status, 'waiting_approval')
  assert.ok((await h.row()).withdrawalChoice?.unrecognized)
  await h.admin.call(h.path + '/approve', {}, 409)
  assert.equal(h.traffic.length, 0)
})

test('混合保留与查询按分句走单独读取，不能继承上轮的撤回选择', async (t) => {
  const f = await fixture(t)
  for (const [text, id] of [
    ['我不想撤回 ' + a + '， ' + b + ' 退款处理了吗？', b],
    ['别撤 ' + a + '，我想查一下 ' + b + ' 的退款进度', b],
    [a + ' 的退款请保留， ' + b + ' 的退款有结果了吗？', b],
    ['保留 ' + a + '， ' + b + ' 的退款状态是什么？', b],
    [a + ' 这笔继续退款， ' + b + ' 到哪一步了', b],
    ['不要撤回 ' + b + '，查 ' + a + ' 的退款进度', a],
    ['查 ' + a + ' 的退款进度，不要撤回 ' + b, a],
    ['不要撤回 ' + a + ' 的退款，查一下 ' + b + ' 的物流', b],
  ]) {
    const v = await f.open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    const previous = new Set(v.jobs().map((j) => j.id))
    await v.send(text)
    const reply = v.session().messages.at(-1)!.text
    const fresh = v.jobs().filter((j) => !previous.has(j.id))
    const read = v.session().intents.at(-1)!
    assert.equal(read.type, text.includes('物流') ? 'logistics.query' : 'order.query', text + ' ' + reply)
    assert.equal(read.status, 'completed', text + ' ' + reply)
    assert.equal(read.entities.orderId, id)
    assert.ok(reply.includes(id), reply)
    if (!text.includes('物流')) {
      assert.equal(read.inquiryFor, 'order.refund')
      assert.equal(
        read.inquiryTaskId,
        v.jobs().find((j) => j.input.orderId === id && j.capabilityId === capabilityId)?.id,
      )
      assert.equal(fresh.length, 0)
      assert.match(reply, /审批/)
    } else {
      assert.equal(fresh.length, 1)
      assert.equal(fresh[0].capabilityId, 'logistics.query')
      assert.ok(!String(fresh[0].input.text).includes(a))
    }
    await v.send(id)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId === capabilityId)
        .map((j) => j.status),
      ['waiting_approval', 'waiting_approval'],
    )
  }
  assert.equal(f.traffic.length, 0)
})

test('混合查询遵守全量审批，重启后仅放行第二单的回执读取，撤销查询授权时不泄漏', async (t) => {
  const { open, admin, env, traffic } = await fixture(t)
  for (const blocked of [false, true]) {
    const v = await open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    const state = env.store.state
    if (blocked) {
      const agent = state.agents[0]
      await admin.call('/agents', {
        ...agent,
        capabilityIds: agent.capabilityIds.filter((id) => id !== 'order.query'),
      })
    } else await admin.call('/policy', { ...state.policy, approval: 'all' })
    const part = '查 ' + b + ' 的退款进度'
    await v.send('不要撤回 ' + a + '，' + part)
    assert.equal(v.session().intents.at(-1)?.inquiryTaskId, undefined)
    const reads = v.jobs().filter((j) => j.capabilityId === 'order.query')
    if (blocked) {
      assert.equal(reads.length, 0)
      assert.doesNotMatch(v.session().messages.at(-1)!.text, /尚未执行|已执行|已退款/)
    } else {
      const [read] = reads
      assert.equal(read?.status, 'waiting_approval')
      assert.equal(read.input.text, part)
      await env.reopenWorkspace()
      await admin.call('/tasks/' + read.id + '/approve', {})
      const target = v.jobs().find((j) => j.input.orderId === b && j.capabilityId === capabilityId)!
      assert.equal(v.session().intents.at(-1)?.inquiryTaskId, target.id, v.session().messages.at(-1)!.text)
      assert.match(v.session().messages.at(-1)!.text, /SC20260519.*退款.*审批/)
    }
    assert.equal(
      v.jobs().filter((j) => j.capabilityId === capabilityId && j.status === 'waiting_approval').length,
      2,
    )
    assert.equal(traffic.length, 0)
  }
})
