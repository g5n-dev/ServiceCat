import { planEvaluation } from '../server/evaluationContext.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Task } from '../shared.ts'
import { fixture, orderId, other, capabilityId } from './connectorFixture.ts'

const dispute = '请撤回订单 ' + orderId + ' 的退款申请'
const statusQuestion = orderId + ' 的退款申请撤回了吗？'
const reference = (m: { id: string; createdAt: number }) => ({ messageId: m.id, at: m.createdAt })

async function setup(t: TestContext) {
  const f = await fixture(t)
  f.response.code = 202
  const v = await f.open()
  await v.send()
  const id = v.current().id
  const path = '/sessions/' + v.id + '/'
  const task = '/tasks/' + id + '/'
  const latest = () => v.session().messages.findLast((m) => m.role === 'user')!
  const job = () => v.jobs().find((x) => x.id === id)!
  const row = async (user = f.admin): Promise<Task> =>
    (await user.call('/state')).tasks.find((x: Task) => x.id === id)
  const decision = async (outcome = 'not_executed') => ({
    ...v.review(),
    outcome,
    withdrawalChoiceId: (await row()).withdrawalChoiceVersion ?? null,
  })
  async function takeover() {
    await f.guest.call(path + 'takeover', {})
    await v.send(dispute)
    return reference(latest())
  }
  return {
    ...f,
    ...v,
    id,
    job,
    row,
    task,
    decision,
    latest,
    takeover,
    resume: () => f.admin.call(path + 'resume', {}),
    reconcile: (payload: unknown, code = 200) => f.admin.call(task + 'reconcile', payload, code),
  }
}

for (const outcome of ['executed', 'not_executed']) {
  test('核实后关闭人工异议，固定原话与当时最后的客户输入，双端重连不漂移 · ' + outcome, async (t) => {
    const v = await setup(t)
    await v.approve()
    assert.equal(v.job().status, 'uncertain')
    const source = await v.takeover()
    const before = await v.decision(outcome)
    await v.send('请先等一下，让我核对一下金额。')
    const later = v.latest().id
    const seen = await v.decision(outcome)
    assert.notEqual(seen.withdrawalChoiceId, before.withdrawalChoiceId)
    await v.env.reopenWorkspace()
    await v.reconcile(before, 409)
    await v.reconcile(seen)
    const saved = { ...source, latestMessageId: later }
    const operator = await v.env.account('operator')
    for (const check of [v.admin, operator]) {
      const row = await v.row(check)
      assert.equal(row.withdrawalChoice, undefined)
      assert.equal(row.withdrawalChoiceVersion, undefined)
      assert.deepEqual(row.reconciliation?.humanWithdrawal, saved)
    }
    await v.send(dispute)
    await v.send('我再确认一下。')
    await v.env.reopenWorkspace()
    const row = await v.row()
    assert.deepEqual(v.job().reconciliation?.humanWithdrawal, saved)
    assert.deepEqual(row.reconciliation?.humanWithdrawal, saved)
    assert.equal(row.withdrawalChoice, undefined)
    assert.equal(row.withdrawalChoiceVersion, undefined)
    assert.equal(row.status, outcome === 'executed' ? 'completed' : 'failed')
    for (const reader of [v.guest, await v.env.account('agent')])
      assert.doesNotMatch(
        JSON.stringify(await reader.call('/state')),
        /humanWithdrawal|reviewedWithdrawal|withdrawalChoice|humanOnly/,
      )
    await v.reconcile(seen, 409)
    await v.admin.call(v.task + 'retry', {}, 400)
    assert.deepEqual(
      v
        .session()
        .messages.filter((m) => m.outcome)
        .map((m) => m.outcome),
      ['uncertain', outcome],
    )
    assert.equal(v.traffic.length, 1)
  })
}

for (const phase of ['running', 'uncertain']) {
  test('AI 已记录撤回，人工再次异议仍使旧核实失效，重启后分别保留两条原话 · ' + phase, async (t) => {
    const v = await setup(t)
    let release = () => {}
    if (phase === 'running') v.response.wait = new Promise<void>((resolve) => (release = resolve))
    const done = v.approve()
    let ai, manual, old
    try {
      if (phase === 'uncertain') await done
      for (let n = 0; n < 300 && !v.traffic.length; n++) await delay(10)
      assert.equal(v.traffic.length, 1)
      assert.equal(v.job().status, phase)
      await v.send(dispute)
      ai = reference(v.latest())
      assert.deepEqual(v.job().withdrawalRequest, ai)
      old = v.review()
      manual = await v.takeover()
    } finally {
      release()
      await done
    }
    assert.equal(v.job().status, 'uncertain')
    if (phase === 'uncertain') await v.reconcile(old, 409)
    await v.env.reopenWorkspace()
    const row = await v.row()
    assert.deepEqual(row.withdrawalRequest, ai)
    assert.deepEqual(row.withdrawalChoice, { human: true, ...manual })
    const seen = await v.decision()
    assert.ok(seen.withdrawalChoiceId)
    for (const body of [v.review(), { ...seen, withdrawalChoiceId: null }]) await v.reconcile(body, 409)
    await v.send(dispute)
    const latest = reference(v.latest())
    await v.reconcile(seen, 409)
    await v.reconcile(await v.decision())
    await v.env.reopenWorkspace()
    assert.deepEqual(v.job().withdrawalRequest, ai)
    assert.deepEqual(v.job().reconciliation?.humanWithdrawal, latest)
    assert.equal((await v.row()).withdrawalChoice, undefined)
    assert.equal(v.traffic.length, 1)
  })
}

test('核实写入回滚不留异议快照或回执，原决定可重试一次', async (t) => {
  const v = await setup(t)
  await v.approve()
  const source = await v.takeover()
  const seen = await v.decision()
  const prior = structuredClone(v.job())
  const db = new DatabaseSync(join(v.env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER reject_final BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.reconciled' BEGIN SELECT RAISE(ABORT,'reject_final'); END",
    )
    const r = await v.admin.request(v.task + 'reconcile', seen)
    assert.ok(!r.ok)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_final')
    db.close()
  }
  assert.deepEqual(v.job(), prior)
  assert.deepEqual(await v.decision(), seen)
  assert.equal(v.session().messages.filter((m) => m.outcome).length, 1)
  await v.env.reopenWorkspace()
  await v.reconcile(seen)
  await v.reconcile(seen, 409)
  assert.deepEqual(v.job().reconciliation?.humanWithdrawal, source)
  assert.equal(
    v.env.store.state.events.filter((e) => e.taskId === v.id && e.type === 'execution.reconciled').length,
    1,
  )
  assert.equal(v.traffic.length, 1)
})

test('未执行的已核实申请不能冒充可保留的失败重试，也不抢占同单新申请', async (t) => {
  const v = await setup(t)
  await v.approve()
  await v.takeover()
  await v.reconcile(await v.decision())
  await v.env.reopenWorkspace()
  await v.resume()
  await v.send('保留原退款申请')
  assert.doesNotMatch(v.session().messages.at(-1)!.text, /已确认保留|仍在处理中|仍在等待审批/)
  assert.match(v.session().messages.at(-1)!.text, /已停止|未执行/)
  assert.equal(v.latest().caseInfo?.retainedWithdrawal, undefined)
  await v.send('重新申请退款 ' + orderId)
  assert.equal(v.current().status, 'waiting_approval')
  assert.notEqual(v.current().id, v.id)
  const fresh = v.current().id
  await v.takeover()
  assert.equal((await v.row()).withdrawalChoice, undefined)
  await v.resume()
  await v.send('撤回退款申请 ' + orderId)
  assert.equal(v.jobs().find((x) => x.id === fresh)?.status, 'cancelled')
  assert.equal(v.job().status, 'failed')
  assert.equal(v.traffic.length, 1)
})

for (const outcome of ['uncertain', 'executed', 'not_executed']) {
  test('交还 AI 后追问撤回进度，只读对应仓库回执 · ' + outcome, async (t) => {
    const v = await setup(t)
    await v.approve()
    await v.takeover()
    if (outcome !== 'uncertain') await v.reconcile(await v.decision(outcome))
    await v.env.reopenWorkspace()
    await v.resume()
    await v.send(statusQuestion)
    const answer = v.session().messages.at(-1)!.text
    assert.match(
      answer,
      outcome === 'uncertain' ? /结果尚未确认|待核实/ : outcome === 'executed' ? /已执行/ : /未执行/,
    )
    assert.match(answer, new RegExp(orderId))
    const read = v.session().intents.find((i) => i.messageId === v.latest().id)
    assert.equal(read?.inquiryFor, 'order.refund')
    assert.equal(read?.inquiryTaskId, v.id)
    assert.equal(v.job().withdrawalRequest, undefined)
    assert.equal(v.traffic.length, 1)
    assert.equal(v.jobs().filter((x) => x.capabilityId === capabilityId).length, 1)
    assert.ok(v.jobs().every((x) => x.input.orderId !== other))
  })
}

test('缺号的撤回进度问题只开回执查询槽，语音预览、终稿、补号与回放一致', async (t) => {
  const f = await fixture(t)
  for (const text of [
    '退款是否已经撤回',
    '退款申请撤回了吗？',
    '我的退款申请呢？',
    '之前的退款申请是否已撤回？',
    '请问退款申请的撤回进度？',
    '撤回的退款申请进度如何？',
    '撤回退款成功了吗？',
    'Did you withdraw my refund?',
  ]) {
    const { id } = await f.guest.call('/sessions', { channel: 'voice' }, 201)
    const p = '/sessions/' + id
    const session = () => f.env.store.getSession(id)!
    const current = () => session().intents.at(-1)!
    const { intent } = await f.admin.call(p + '/partial', { text })
    assert.equal(intent.type, 'order.query', text)
    await f.guest.call(p + '/messages', { text })
    assert.equal(current().inquiryFor, 'order.refund', text)
    assert.equal(current().status, 'missing', text)
    await f.guest.call(p + '/messages', { text: orderId })
    assert.equal(current().inquiryFor, 'order.refund', text)
    assert.equal(current().inquiryResult, 'not_found', text)
    assert.match(session().messages.at(-1)!.text, /没有找到.*退款记录/, text)
    const plans = planEvaluation(f.env.store.state, {
      id: 'q',
      agentId: session().agentId,
      text: orderId,
      expected: 'order.query',
      origin: { kind: 'turn', sessionId: id, messageId: current().messageId! },
    })
    assert.equal(plans.length, 1, text)
    assert.equal(plans[0].intent.inquiryFor, 'order.refund', text)
    assert.ok(
      plans[0].calls.every((c) => c.id === 'order.query'),
      text,
    )
    assert.ok(!f.env.store.state.tasks.some((j) => j.sessionId === id), text)
  }
  assert.equal(f.traffic.length, 0)
})

test('同号取消、其他订单和未决退款并存，撤回进度只读各自审批，不续办写操作', async (t) => {
  const v = await setup(t)
  await v.approve()
  await v.send('申请退款 ' + other)
  await v.send('取消订单 ' + orderId)
  const snapshot = structuredClone(v.jobs())
  for (const [text, cap, id] of [
    ['请问订单 ' + orderId + '，退款申请撤回了吗？', capabilityId, orderId],
    ['撤回退款申请 ' + orderId + ' 成功了吗？', capabilityId, orderId],
    ['退款申请 ' + other + ' 的撤回进度呢？', capabilityId, other],
    ['订单 ' + orderId + ' 的取消订单申请是否已撤销？', 'order.cancel', orderId],
    ['Did you withdraw my refund for ' + orderId + '?', capabilityId, orderId],
  ]) {
    const target = v.jobs().find((j) => j.input.orderId === id && j.capabilityId === cap)!
    assert.ok(target)
    await v.send(text)
    const read = v.session().intents.at(-1)!
    assert.equal(read.inquiryTaskId, target.id, text)
    assert.equal(read.inquiryFor, cap === capabilityId ? 'order.refund' : 'order.cancel', text)
    assert.deepEqual(v.jobs(), snapshot)
  }
  assert.equal(v.traffic.length, 1)
})

test('自定义退费名称只在明确撤回时写入旧申请，查询、否定和另一单均不改动', async (t) => {
  const f = await fixture(t)
  const rule = f.env.store.state.rules.find((r) => r.id === 'alias-credit')!
  await f.admin.call('/rules', { ...rule, keywords: ['售后退费'] })
  const v = await f.open()
  await v.send('申请售后退费 ' + orderId)
  await v.approve()
  const old = v.review()
  await f.env.reopenWorkspace()
  await v.send(orderId + ' 的售后退费申请撤回了吗？')
  assert.equal(v.session().intents.at(-1)?.inquiryTaskId, v.current().id)
  for (const input of ['不要撤回 ' + orderId + ' 的售后退费申请', '撤回 ' + other + ' 的售后退费申请']) {
    await v.send(input)
    assert.equal(v.current().withdrawalRequest, undefined)
    assert.equal(v.current().updatedAt, old.updatedAt)
  }
  await v.send('请撤回 ' + orderId + ' 的售后退费申请')
  const m = v.session().messages.findLast((x) => x.role === 'user')!
  assert.deepEqual(v.current().withdrawalRequest, reference(m))
  assert.match(v.session().messages.at(-1)!.text, /尚未确认/)
  await f.admin.call(v.path() + '/reconcile', old, 409)
  await f.admin.call(v.path() + '/reconcile', v.review())
  assert.equal(f.traffic.length, 1)
})

test('撤回进度查询遵守审批和授权，等待时撤下读取权限不会交付结果或改写原申请', async (t) => {
  const v = await setup(t)
  await v.approve()
  const old = structuredClone(v.job())
  await v.admin.call('/policy', { ...v.env.store.state.policy, approval: 'all' })
  await v.send(statusQuestion)
  const query = v.jobs().find((j) => j.capabilityId === 'order.query')
  assert.equal(query?.status, 'waiting_approval')
  assert.doesNotMatch(v.session().messages.at(-1)!.text, /退款结果尚未确认/)
  const agent = v.env.store.state.agents[0]
  await v.admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((c) => c !== 'order.query'),
  })
  await v.admin.call('/tasks/' + query!.id + '/approve', {})
  for (let n = 0; n < 150 && v.jobs().find((j) => j.id === query!.id)?.status !== 'failed'; n++)
    await delay(10)
  assert.equal(v.jobs().find((j) => j.id === query!.id)?.status, 'failed')
  assert.deepEqual(v.job(), old)
  assert.doesNotMatch(v.session().messages.at(-1)!.text, /退款结果尚未确认/)
  assert.equal(v.traffic.length, 1)
})

test('没有说明业务的撤回追问不能让下一句单号补全旧退款申请', async (t) => {
  const f = await fixture(t)
  for (const question of ['撤回了吗？', '是否已撤回', '撤销成功了没？', '我刚才的申请撤回了吗？']) {
    const v = await f.open()
    await v.send('申请退款')
    const missing = v.session().intents.at(-1)!
    assert.equal(missing.status, 'missing')
    await v.send(question)
    assert.match(v.session().messages.at(-1)!.text, /完整订单号/, question)
    assert.ok(missing.contextClosed)
    await v.send(orderId)
    assert.ok(!v.jobs().some((j) => j.capabilityId === capabilityId), question)
  }
  assert.equal(f.traffic.length, 0)
})

test('交还 AI 后假设撤回费用不能停止真实待办，独立明确指令再按单处理', async (t) => {
  const v = await setup(t)
  await v.send('退款 ' + other)
  await v.send('取消订单 ' + orderId)
  await v.takeover()
  await v.send('请撤回 ' + other + ' 的退款申请。')
  await v.send('请撤回 ' + orderId + ' 的取消订单申请。')
  await v.resume()
  for (const text of [
    '如果撤回' + orderId + '的退款申请，需要手续费吗？',
    '假如我撤回 ' + orderId + ' 的退款申请，是否收手续费？',
    '撤回' + orderId + '的退款申请，会收费吗？',
  ]) {
    await v.send(text)
    assert.deepEqual(
      v.jobs().map((j) => j.status),
      Array(3).fill('waiting_approval'),
      text,
    )
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已撤回尚未执行/)
  }
  await v.send(dispute)
  assert.equal(v.job().status, 'cancelled')
  assert.equal(v.jobs().filter((j) => j.status === 'waiting_approval').length, 2)
  assert.equal(v.traffic.length, 0)
})

test('交还 AI 后同一订单两项都明确撤回时，不漏掉撤单申请也不影响另一笔退款', async (t) => {
  const f = await fixture(t)
  for (const text of [
    '请撤回' + orderId + '的退款和取消订单申请。',
    '请撤回' + orderId + '的退款和取消订单申请，保留' + other + '的退款。',
    orderId + '的退款和取消订单申请都撤回。',
  ]) {
    const v = await f.open()
    await v.send()
    await v.send('退款 ' + other)
    await v.send('取消订单 ' + orderId)
    const path = '/sessions/' + v.id + '/'
    await f.guest.call(path + 'takeover', {})
    await v.send(text)
    await f.admin.call(path + 'resume', {})
    for (const question of [
      '撤回 ' + orderId + ' 的退款和取消订单申请了吗？',
      '请不要撤回 ' + orderId + ' 的退款和取消订单申请',
      '如果撤回 ' + orderId + ' 的退款和取消订单申请，要收费吗？',
    ]) {
      await v.send(question)
      assert.ok(
        v.jobs().every((j) => j.status === 'waiting_approval'),
        question,
      )
    }
    await v.send(text)
    await f.env.reopenWorkspace()
    assert.equal(v.jobs().length, 3)
    assert.deepEqual(
      v.jobs().map((j) => j.status),
      ['cancelled', 'waiting_approval', 'cancelled'],
    )
    assert.match(v.session().messages.at(-1)!.text, /退款.*取消订单/)
    assert.equal(f.traffic.length, 0)
  }
})
