import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, good, orderId as a, other as b, capabilityId } from './connectorFixture.ts'
import { planEvaluation } from '../server/evaluationContext.ts'
import type { Task } from '../shared.ts'

const expand = (raw: string) => raw.replaceAll('甲', a).replaceAll('乙', b)
const applications = ['甲的退款申请', '乙的退款申请', '甲的取消订单申请']
async function prepare(t: TestContext) {
  const f = await fixture(t)
  async function open(manual = true) {
    const v = await f.open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send('取消订单 ' + a)
    const originals = v.jobs().toReversed()
    assert.deepEqual(
      originals.map((j) => j.capabilityId),
      [capabilityId, capabilityId, 'order.cancel'],
    )
    const path = '/sessions/' + v.id + '/'
    const latest = () => v.session().messages.findLast((m) => m.role === 'user')!
    const rows = async () => {
      const { tasks } = await f.admin.call('/state')
      return originals.map(({ id }) => tasks.find((j: Task) => j.id === id) as Task)
    }
    const sources: string[] = []
    if (manual) {
      await f.guest.call(path + 'takeover', {})
      for (const app of applications) {
        await v.send('请撤回' + expand(app))
        sources.push(latest().id)
      }
      await f.admin.call(path + 'resume', {})
    }
    const old = await rows()
    if (manual)
      assert.deepEqual(
        old.map((j) => j.withdrawalChoice?.messageId),
        sources,
      )
    const approve = (i: number, snapshot: Task | undefined, code = 409) =>
      f.admin.call(
        '/tasks/' + old[i].id + '/approve',
        { withdrawalChoiceId: snapshot?.withdrawalChoiceVersion },
        code,
      )
    const answer = () => v.session().messages.at(-1)!.text
    return { ...v, answer, rows, sources, old, latest, approve }
  }
  return { ...f, open }
}

test('正反语序、同单互补业务和省略只解决原审批，按人工消息精确解除核实，重启后旧窗口不可操作', async (t) => {
  const f = await prepare(t)
  const agent = await f.env.account('agent')
  for (const [input, withdraw, keep] of [
    ['乙的退款申请保留并请撤回甲的退款申请。', 0, 1],
    ['甲的退款申请不要撤，乙的先撤回。', 1, 0],
    ['只撤甲的退款申请，乙订单的退款先别撤。', 0, 1],
    ['甲退款申请保留，取消订单申请撤回。', 2, 0],
    ['撤回甲的退款申请，但别撤回甲的取消订单申请。', 0, 2],
    ['甲不要退，乙的退款继续。', 0, 1],
  ] as const) {
    const v = await f.open()
    await v.send(expand(input))
    await f.env.reopenWorkspace()
    const now = await v.rows(),
      id = v.latest().id
    assert.equal(v.jobs().length, 3)
    assert.deepEqual(
      now.map((j) => j.status),
      v.old.map((_, i) => (i === withdraw ? 'cancelled' : 'waiting_approval')),
      input,
    )
    assert.equal(now[withdraw].withdrawalRequest?.messageId, id)
    assert.equal(now[keep].withdrawalChoiceVersion, 'retained:' + id)
    assert.equal(now[keep].withdrawalChoice, undefined)
    assert.deepEqual(v.latest().caseInfo?.retainedWithdrawal, {
      intentId: now[keep].intentId,
      answerId: v.sources[keep],
    })
    const sibling = 3 - withdraw - keep
    assert.equal(now[sibling].withdrawalChoice?.messageId, v.sources[sibling])
    assert.ok(now.every((j) => !j.attempts))
    assert.match(v.answer(), /已确认保留.*仍需审批/)
    assert.match(v.answer(), /已撤回尚未执行/)
    await v.approve(keep, v.old[keep])
    await v.approve(sibling, undefined)
    for (const reader of [f.guest, agent])
      assert.doesNotMatch(
        JSON.stringify(await reader.call('/state')),
        /retainedWithdrawal|withdrawalChoice|humanOnly/,
      )
  }
  assert.equal(f.traffic.length, 0)
})

test('两份明确保留逐项关联原话，只有核对后批准的一笔能够投递，不合并两次核实', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  await v.send(expand('请保留甲的退款申请和乙的退款申请'))
  await f.env.reopenWorkspace()
  const id = v.latest().id,
    now = await v.rows()
  assert.deepEqual(
    v.latest().caseInfo?.retainedWithdrawals,
    now.slice(0, 2).map((j, i) => ({ intentId: j.intentId, answerId: v.sources[i] })),
  )
  assert.deepEqual(
    now.slice(0, 2).map((j) => j.withdrawalChoiceVersion),
    ['retained:' + id, 'retained:' + id],
  )
  await v.approve(0, v.old[0])
  await v.approve(1, v.old[1])
  await v.approve(2, undefined)
  f.response.body = good
  await v.approve(0, now[0], 200)
  for (let i = 0; i < 200 && v.jobs().find((j) => j.id === now[0].id)?.status !== 'completed'; i++)
    await delay(10)
  assert.deepEqual(
    (await v.rows()).map((j) => j.status),
    ['completed', 'waiting_approval', 'waiting_approval'],
  )
  assert.deepEqual(
    f.traffic.map((t) => t.body.orderId),
    [a],
  )
})

test('有无交接、标点均不把否定句当撤回。进度只绑定乙原始任务，同步复测不发起写入', async (t) => {
  const f = await prepare(t)
  for (const manual of [true, false]) {
    const v = await f.open(manual)
    for (const prefix of ['并非要', '哪里说过要', '我反对', '我并没同意', '我只是听说可以']) {
      const text = expand(prefix + '撤回甲的退款申请' + (manual ? '，' : '') + '而是问乙的退款进度')
      await v.send(text)
      const intent = v.session().intents.at(-1)!
      assert.equal(intent.inquiryTaskId, v.old[1].id, text)
      assert.equal(intent.inquiryFor, 'order.refund')
      assert.ok(
        (await v.rows()).every(
          (t) => t.status === 'waiting_approval' && (!manual || t.withdrawalChoice?.human),
        ),
        text,
      )
      assert.doesNotMatch(v.answer(), /已撤回/)
      const [plan] = planEvaluation(f.env.store.state, {
        id: 'mixed',
        agentId: v.session().agentId,
        text,
        expected: 'order.query',
        origin: { kind: 'turn', sessionId: v.id, messageId: v.latest().id },
      })
      assert.equal(plan.intent.inquiryFor, 'order.refund')
      assert.equal(plan.intent.entities.orderId, b)
      assert.ok(plan.calls.every((c) => c.id === 'order.query'))
    }
  }
  assert.equal(f.traffic.length, 0)
})

test('条件、问句、双否定、同单冲突和多业务歧义不失去任何警示，不虚报已撤，不新建申请', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  for (const input of [
    '先不要撤回甲的退款申请，保留甲的取消订单申请',
    '甲的退款申请先别撤回，甲的取消订单申请先保留',
    '不要撤回甲的退款申请，也别撤回甲的取消订单申请',
    '如果免手续费，就撤回甲的退款申请，乙的保留',
    '可以撤回甲的退款申请，保留乙的退款申请吗？',
    '撤回甲的退款申请，保留甲的退款申请',
    '甲的先撤回，保留乙的退款申请',
    '撤回乙的退款申请，甲的保留',
    '请撤回 SC2026 0518 的退款申请，保留乙的退款申请',
    '请保留乙，不要撤回甲',
    '我刚才说的是乙，不是甲。',
  ]) {
    await v.send(expand(input))
    const now = await v.rows()
    assert.deepEqual(
      now.map((j) => j.withdrawalChoice?.messageId),
      v.sources,
      input,
    )
    assert.ok(now.every((j) => j.status === 'waiting_approval' && !j.attempts))
    assert.equal(v.jobs().length, 3)
    assert.doesNotMatch(v.answer(), /已撤回|已确认保留/)
    await v.approve(2, undefined)
  }
  assert.equal(f.traffic.length, 0)
})

test('先撤甲再问乙，审批只读原始分句，重启后仍需通过查询授权和来源核验', async (t) => {
  const f = await prepare(t)
  await f.admin.call('/policy', { ...f.env.store.state.policy, approval: 'all' })
  for (const mode of ['linked', 'drift', 'revoked']) {
    const v = await f.open()
    const part = b + ' 的退款进度呢？'
    const text = '撤回 ' + a + ' 的退款申请，' + part
    await v.send(text)
    const read = v.jobs().find((j) => j.capabilityId === 'order.query')!
    assert.equal(read?.status, 'waiting_approval')
    assert.equal(read.input.text, part)
    assert.equal(v.session().intents.at(-1)?.inquiryTaskId, undefined)
    assert.match(v.answer(), /已撤回/)
    const [plan] = planEvaluation(f.env.store.state, {
      id: 'mixed',
      agentId: v.session().agentId,
      text,
      expected: 'order.query',
      origin: { kind: 'turn', sessionId: v.id, messageId: v.latest().id },
    })
    assert.equal(plan.intent.inquiryFor, 'order.refund')
    assert.equal(plan.inputText, part)
    assert.deepEqual(
      plan.calls.map((c) => [c.id, c.approval]),
      [['order.query', true]],
    )
    if (mode === 'drift') {
      v.latest().text = expand('撤回甲的退款申请，我没有问乙的退款进度')
      f.env.store.save(true)
    }
    await f.env.reopenWorkspace()
    if (mode === 'revoked') {
      const agent = f.env.store.state.agents[0]
      await f.admin.call('/agents', {
        ...agent,
        capabilityIds: agent.capabilityIds.filter((id) => id !== 'order.query'),
      })
    }
    await f.admin.call('/tasks/' + read.id + '/approve', {})
    const current = () => v.jobs().find((j) => j.id === read.id)!
    for (let i = 0; i < 200 && ['running', 'queued', 'verifying'].includes(current().status); i++)
      await delay(10)
    assert.equal(current().status, mode === 'linked' ? 'completed' : 'failed', JSON.stringify(current()))
    assert.equal(v.session().intents.at(-1)?.inquiryTaskId, mode === 'linked' ? v.old[1].id : undefined)
    assert.deepEqual(
      (await v.rows()).map((j) => j.status),
      ['cancelled', 'waiting_approval', 'waiting_approval'],
    )
    assert.equal(v.jobs().length, 4)
  }
  assert.equal(f.traffic.length, 0)
})

test('SQLite 拒绝撤回提交时不会提前清除同轮另一笔人工异议', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  const text = expand('请撤回甲的退款申请，保留乙的退款申请')
  try {
    db.exec(
      "CREATE TRIGGER reject_mixed BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.cancelled' BEGIN SELECT RAISE(ABORT,'reject_mixed'); END",
    )
    assert.equal((await f.guest.request('/sessions/' + v.id + '/messages', { text })).ok, false)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_mixed')
    db.close()
  }
  await f.env.reopenWorkspace()
  const now = await v.rows()
  assert.deepEqual(
    now.map((t) => t.withdrawalChoice?.messageId),
    v.sources,
  )
  assert.ok(now.every((t) => t.status === 'waiting_approval' && !t.attempts))
  await v.approve(1, undefined)
  await v.send(text)
  assert.equal((await v.rows())[1].withdrawalChoiceVersion, 'retained:' + v.latest().id)
  assert.deepEqual(
    (await v.rows()).map((j) => j.status),
    ['cancelled', 'waiting_approval', 'waiting_approval'],
  )
  assert.equal(f.traffic.length, 0)
})

test('保留对象缺号，独立的退款撤回仍阻止派发，说明审批与撤回的不同状态', async (t) => {
  const f = await prepare(t)
  for (const clarify of [true, false]) {
    const v = await f.open()
    await v.send(expand('请撤回乙的退款申请，保留取消订单申请'))
    await f.env.reopenWorkspace()
    const rows = await v.rows()
    assert.deepEqual(
      rows.map((j) => j.withdrawalChoice?.messageId),
      v.sources,
    )
    assert.deepEqual(
      rows.map((j) => !!j.refundApplicationWithdrawn),
      [false, true, false],
    )
    assert.ok(rows.every((j) => j.status === 'waiting_approval'))
    assert.match(v.answer(), new RegExp(b + '.*不会执行.*待办尚未取消.*完整订单号'))
    await v.approve(1, undefined)
    if (clarify) {
      await v.send(expand('请撤回乙的退款申请，保留甲的取消订单申请'))
      const [first, second, cancel] = await v.rows()
      assert.ok(first.withdrawalChoice?.human)
      assert.equal(second.status, 'cancelled')
      assert.equal(cancel.withdrawalChoiceVersion, 'retained:' + v.latest().id)
      await v.approve(2, rows[2])
    } else {
      // Even the latest review cannot override a subsequent refusal.
      await v.approve(1, rows[1], 409)
      const original = v.jobs().find((j) => j.id === rows[1].id)!
      assert.equal(original.status, 'waiting_approval')
      assert.equal(original.approvedAt, undefined)
      assert.equal(original.attempts, 0)
    }
  }
  assert.equal(f.traffic.length, 0)
})
