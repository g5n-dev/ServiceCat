import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { readTurnHistory } from '../turnHistory.ts'
import type { Evaluation, Session } from '../shared.ts'
import { environment } from './httpFixture.ts'
import { fixture, capabilityId, orderId as a, other as b } from './connectorFixture.ts'

const both = '退款进度 ' + a + '，退款进度 ' + b
const refund = '申请退款 ' + a
const cancel = '撤回退款 ' + a
const latest = (s: Session) => s.messages.findLast((m) => m.role === 'user')!

function testRow(s: Session, m = latest(s)): Evaluation {
  return {
    id: 'assigned',
    agentId: s.agentId,
    text: m.text,
    expected: 'order.query',
    origin: { kind: 'turn', sessionId: s.id, messageId: m.id },
  }
}

test('多项回执选择跨查单、纠正、再次补号与重启，不重开缺号退款，也允许客户重新提出申请', async (t) => {
  const ctx = await fixture(t)
  for (const later of [
    [a, a],
    [b, '营业时间', a],
    ['我指的是第二项', a],
    ['查物流 ' + b, a],
    ['查看第一笔退款', a],
    ['我只想看上次退款', a],
    ['把刚才的退款申请撤回吧', a],
  ]) {
    const { send, session, jobs, id } = await ctx.open()
    for (const text of ['申请退款', both, '再说一遍']) await send(text)
    assert.equal(session().intents[0].contextClosed, true)
    for (const text of later.slice(0, -1)) await send(text)
    if (later[0] === b) await ctx.env.reopenWorkspace()
    const partial = await ctx.admin.call('/sessions/' + id + '/partial', { text: a })
    assert.notEqual(partial.intent?.type, 'order.refund')
    await send(a)
    const plans = prepareEvaluations(ctx.env.store.state)(testRow(session())).plan()
    assert.ok(
      plans.every((p) => p.calls.every((c) => c.id !== capabilityId)),
      later.join('→'),
    )
    assert.ok(
      jobs().every((j) => j.capabilityId !== capabilityId),
      later.join('→'),
    )
    const report = await ctx.admin.call('/evaluations/branch', {
      sessionId: id,
      messageId: latest(session()).id,
      inputs: [a],
      sandbox: { tools: {} },
    })
    assert.deepEqual(report.original, report.branch[0])
    assert.ok(report.original.jobs.every((j: { capabilityId: string }) => j.capabilityId !== capabilityId))
    await send('我确认重新申请退款 ' + a)
    assert.deepEqual(
      jobs()
        .filter((j) => j.capabilityId === capabilityId)
        .map((j) => j.status),
      ['waiting_approval'],
    )
  }
  assert.equal(ctx.traffic.length, 0)
})

test('从人工或 DSL 转接后恢复，人工发言不作 AI 前文，改写分支、正式评测、沙盒与实时意图一致', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  for (const via of ['takeover', 'transfer', 'pause']) {
    const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
    const path = '/sessions/' + id
    const session = () => env.store.getSession(id)!
    const send = async (text: string) => {
      await guest.call(path + '/messages', { text })
      return latest(session())
    }
    await send('申请退款')
    if (via === 'transfer') await send('我要转人工')
    else await guest.call(path + '/takeover', {})
    assert.equal(session().status, 'human')
    const manual = await send('取消订单')
    await admin.call(path + '/messages', { text: '请补充订单号，由我核对。' })
    assert.equal(manual.caseInfo?.humanOnly, true)
    assert.match(prepareEvaluations(env.store.state)(testRow(session(), manual)).contextError!, /人工接待/)
    await admin.call(
      '/evaluations/branch',
      { sessionId: id, messageId: manual.id, inputs: [manual.text], sandbox: { tools: {} } },
      409,
    )
    if (via === 'pause') await admin.call(path + '/pause', {})
    await admin.call(path + '/resume', {})
    await send('嗯')
    await env.reopenWorkspace()
    const { intent } = await admin.call(path + '/partial', { text: b })
    assert.equal(intent?.type, 'order.query')
    const m = await send(b)
    assert.equal(m.caseInfo?.aiResumed, true)
    const projection = readTurnHistory(session(), m.id)!
    assert.ok(!projection.error)
    assert.equal(projection.ordinal, via === 'transfer' ? 5 : 4)
    assert.deepEqual(projection.positions, via === 'transfer' ? [1, 2] : [1])
    assert.equal(session().intents.at(-1)?.type, 'order.query')
    const sample = testRow(session())
    const prepared = prepareEvaluations(env.store.state)(sample)
    assert.equal(prepared.plan()[0].intent.type, 'order.query')
    assert.equal(prepared.contextCount, projection.prefix.length)
    const before = structuredClone(env.store.state.tasks)
    const branch = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId: m.id,
      inputs: [a, '查物流 ' + b],
      sandbox: { tools: {} },
    })
    assert.equal(branch.original.intents[0].type, 'order.query')
    assert.deepEqual(
      branch.branch.map((r: { intents: { type: string }[] }) => r.intents[0].type),
      ['order.query', 'logistics.query'],
    )
    assert.equal(branch.contextCount, projection.prefix.length)
    env.store.state.evaluations = [sample]
    for (const args of [{ sandbox: { tools: {} } }, { ids: [sample.id] }]) {
      const [result] = await admin.call('/evaluations/run', args)
      assert.equal(result.actual, 'order.query')
      assert.equal(result.passed, true)
    }
    assert.deepEqual(env.store.state.tasks, before)
    assert.ok(
      before
        .filter((job) => job.sessionId === id)
        .every((job) => job.capabilityId === 'human.transfer' || job.capabilityId === 'order.query'),
    )
    const visitor = (await guest.call('/state')).sessions.find((s: Session) => s.id === id)
    assert.ok(visitor.messages.every((item: Session['messages'][number]) => !item.caseInfo))
    await send('申请退款 ' + a)
    assert.equal(session().intents.at(-1)?.status, 'waiting_approval')
    await guest.call(path + '/takeover', {})
    await admin.call(path + '/resume', {})
    await send('申请退款 ' + a)
    assert.equal(
      env.store.state.tasks.filter((j) => j.sessionId === id && j.capabilityId === 'order.refund').length,
      1,
    )
    await send('退款 ' + a + ' 处理了吗？')
    assert.equal(session().intents.at(-1)?.inquiryResult, 'linked')
  }
})

test('人工交还与首条回执事务可回滚，暂停 AI 不清除缺号意图，人工交还才关闭', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id } = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + id
  const send = (text: string) => guest.call(path + '/messages', { text })
  const session = () => env.store.getSession(id)!
  await send('申请退款')
  await admin.call(path + '/pause', {})
  await admin.call(path + '/resume', {})
  await send(a)
  assert.equal(session().intents.at(-1)?.status, 'waiting_approval')
  await send('取消另一笔订单')
  assert.equal(session().intents.at(-1)?.status, 'missing')
  await guest.call(path + '/takeover', {})
  const open = session().intents.at(-1)!
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER rejected BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='session.resume' BEGIN SELECT RAISE(ABORT,'test_resume'); END",
    )
    await admin.call(path + '/resume', {}, 400)
    assert.equal(session().status, 'human')
    assert.equal(open.contextClosed, undefined)
    assert.equal(session().awaitingAiTurn, undefined)
    db.exec('DROP TRIGGER rejected')
    await admin.call(path + '/resume', {})
    assert.equal(open.contextClosed, true)
    const message = { text: b, clientMessageId: randomUUID() }
    db.exec(
      "CREATE TRIGGER rejected BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='message.received' BEGIN SELECT RAISE(ABORT,'test_input'); END",
    )
    await guest.call(path + '/messages', message, 400)
    assert.equal(session().awaitingAiTurn, true)
    db.exec('DROP TRIGGER rejected')
    await guest.call(path + '/messages', message)
    assert.equal((await guest.call(path + '/messages', message)).duplicate, true)
  } finally {
    db.close()
  }
  await env.reopenWorkspace()
  assert.equal(session().messages.filter((m) => m.caseInfo?.aiResumed).length, 1)
  assert.equal(session().intents.at(-1)?.type, 'order.query')
  assert.ok(env.store.state.tasks.every((t) => t.capabilityId !== 'order.cancel'))
  await admin.call(
    '/tasks/' + env.store.state.tasks.find((j) => j.capabilityId === 'order.refund')!.id + '/approve',
    {},
  )
  assert.equal(env.store.state.tasks.find((j) => j.capabilityId === 'order.refund')!.status, 'completed')
})

test('撤回按同订单同业务的实际申请排序。已撤回、越界、否定和询问不改变后续审批', async (t) => {
  const ctx = await fixture(t)
  for (const [first, second] of [
    ['撤回第一笔退款 ' + a, '撤回第二笔退款 ' + a],
    ['撤回第1笔退款 ' + a, '撤回第2笔退款 ' + a],
    ['withdraw my first refund request for ' + a, 'withdraw my second refund request for ' + a],
    ['取消第一个退款申请 ' + a, '撤回最后一笔退款 ' + a],
  ]) {
    const { send, jobs, session } = await ctx.open()
    await send(refund)
    await send(cancel)
    await send(first)
    assert.equal(jobs().length, 1)
    assert.equal(jobs()[0].status, 'cancelled')
    await send(refund)
    const snapshot = structuredClone(jobs())
    for (const text of [
      first,
      '撤回第三笔退款 ' + a,
      '我不想撤回第二笔退款 ' + a,
      '第二笔退款 ' + a + ' 还有效吗？',
      '我想确认第二笔退款 ' + a,
      '第一笔退款 ' + a + ' 撤回了吗？',
      '保留第二笔退款 ' + a + '，第一笔不要办了',
    ]) {
      await send(text)
      assert.deepEqual(jobs(), snapshot, text)
      const plan = prepareEvaluations(ctx.env.store.state)(testRow(session())).plan()
      assert.ok(plan.every((p) => !p.calls.some((c) => c.id === capabilityId)))
    }
    await ctx.env.reopenWorkspace()
    await send(second)
    assert.match(session().messages.at(-1)!.text, /已撤回/)
    assert.deepEqual(
      jobs().map((j) => j.status),
      ['cancelled', 'cancelled'],
    )
    for (const j of jobs()) await ctx.admin.call('/tasks/' + j.id + '/approve', {}, 400)
  }
  assert.equal(ctx.traffic.length, 0)
})

test('多单无编号或单号与序号不匹配，不能按当前审批列表位置撤回另一单', async (t) => {
  const ctx = await fixture(t)
  const { send, jobs, session } = await ctx.open()
  await send(refund)
  await send('申请退款 ' + b)
  for (const input of [
    '撤回第二笔退款',
    '撤回第二笔退款 ' + b,
    '撤回第一笔退款 ' + a + '，第二笔退款 ' + b,
  ]) {
    await send(input)
    assert.deepEqual(
      jobs().map((j) => j.status),
      ['waiting_approval', 'waiting_approval'],
    )
  }
  await send('撤回第一笔退款 ' + b)
  assert.match(session().messages.at(-1)!.text, /已撤回.*SC20260519/)
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['cancelled', 'waiting_approval'],
  )
  assert.equal(ctx.traffic.length, 0)
})

test('多项回执直接补号、合并为一次澄清或超过拆分上限时都不能复活旧申请，单独插问物流仍可补号', async (t) => {
  const ctx = await fixture(t)
  for (const text of [
    both,
    '查询退款进度 ' + a + ' 和 ' + b,
    Array.from({ length: 9 }, (_, n) => '退款进度 SC2026052' + n).join('，'),
    '查物流 ' + b,
  ]) {
    const { send, jobs, session } = await ctx.open()
    const shipping = text.startsWith('查物流')
    await send('申请退款')
    await send(text)
    await send(a)
    if (!shipping) {
      await ctx.env.reopenWorkspace()
      await send(a)
      const plan = prepareEvaluations(ctx.env.store.state)(testRow(session())).plan()
      assert.ok(
        plan.every((p) => p.calls.every((c) => c.id !== capabilityId)),
        text,
      )
    }
    assert.equal(jobs().filter((j) => j.capabilityId === capabilityId).length, shipping ? 1 : 0, text)
  }
  assert.equal(ctx.traffic.length, 0)
})

test('自定义业务名称的序号按已提交记录定位，重复撤回旧笔不影响当前申请', async (t) => {
  const ctx = await fixture(t)
  const rule = ctx.env.store.state.rules.find((r) => r.id === 'alias-credit')!
  await ctx.admin.call('/rules', {
    ...rule,
    id: 'alias-private',
    type: 'warehouse.reverse',
    keywords: ['售后退费'],
  })
  const { send, jobs } = await ctx.open()
  for (const text of ['售后退费', '撤回售后退费', '售后退费', '撤回第一笔售后退费'])
    await send(text + ' ' + a)
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['waiting_approval', 'cancelled'],
  )
  await send('撤回第二笔售后退费 ' + a)
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['cancelled', 'cancelled'],
  )
  assert.equal(ctx.traffic.length, 0)
})

test('共用句尾业务的并列订单都读对应回执，不能把第一项改为普通订单查询', async (t) => {
  const ctx = await fixture(t)
  for (const [clause, operation] of [
    ['改址进度', 'order.address'],
    ['取消订单申请进度', 'order.cancel'],
    ['退款进度', 'order.refund'],
  ]) {
    const { send, session, jobs } = await ctx.open()
    const text = '请查询 ' + a + ' 和 ' + b + ' 的' + clause
    await send(text)
    const targets = [a, b].map((id) => [id, operation])
    const row = (i: Session['intents'][number]) => [i.entities.orderId, i.inquiryFor]
    assert.deepEqual(session().intents.map(row), targets, text)
    assert.equal(session().messages.at(-1)!.card, undefined)
    assert.equal(jobs().length, 0)
    const replay = prepareEvaluations(ctx.env.store.state)(testRow(session())).plan()
    assert.deepEqual(
      replay.map((p) => row(p.intent)),
      targets,
    )
    await send('再说一遍')
    await send(a)
    assert.deepEqual(row(session().intents.at(-1)!), targets[0])
    assert.equal(jobs().length, 0)
  }
})

test('旧记录遗留的补号审批也要检查期间的多项回执，不能在重启后批准', async (t) => {
  const ctx = await fixture(t)
  for (const query of [both, '查询退款进度 ' + a + ' 和 ' + b]) {
    const { send, session, jobs, approve } = await ctx.open()
    await send('申请退款')
    await send(query)
    // Simulate the previous planner leaving the unanswered slot resumable.
    delete session().intents[0].contextClosed
    if (session().intents.at(-1)!.status === 'missing') await send(a)
    await send(a)
    assert.equal(jobs().find((j) => j.capabilityId === capabilityId)?.status, 'waiting_approval')
    await ctx.env.reopenWorkspace()
    const result = await approve()
    assert.deepEqual([result.status, result.attempts], ['failed', 0])
  }
  assert.equal(ctx.traffic.length, 0)
})
