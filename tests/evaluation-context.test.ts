import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BadCase } from '../badcases.ts'
import type { Comparison } from '../quality.ts'
import { maxBranchHistory } from '../sandbox.ts'
import type { Evaluation, Session } from '../shared.ts'
import { planEvaluation } from '../server/evaluationContext.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

test('真实补槽经坏例复测、提升、策略对照和沙盒保留原意图；后来的撤回和重启不改写前文', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  const session = () => env.store.getSession(sessionId)!
  const say = async (text: string) => {
    await guest.call('/sessions/' + sessionId + '/messages', { text })
    return session().messages.findLast((m) => m.role === 'user')!
  }
  const first = await say('取消订单')
  await say('嗯')
  await say('查物流 SC20260519')
  const anchor = await say('SC20260518')
  const live = session().intents.at(-1)!
  assert.equal(live.type, 'order.cancel')
  assert.equal(live.status, 'waiting_approval')
  assert.equal(session().intents[0].status, 'cancelled')
  const { original } = await admin.call('/evaluations/branch', {
    sessionId,
    messageId: anchor.id,
    inputs: [anchor.text],
    sandbox: { tools: {} },
  })
  assert.equal(original.intents[0].type, live.type)
  const item: BadCase = await admin.call(
    '/badcases',
    {
      sessionId,
      messageId: anchor.id,
      expected: live.type,
      cause: 'intent',
      owner: '',
      notes: '',
      outcome: '',
      status: 'open',
    },
    201,
  )
  const testPath = '/badcases/' + item.id
  const check = async (entry: BadCase): Promise<BadCase> => {
    const result = await admin.call(testPath + '/retest', { updatedAt: entry.updatedAt })
    assert.equal(result.actual, live.type)
    assert.equal(result.passed, true)
    return result
  }
  const tested = await check(item)
  const promoted = await admin.call(testPath + '/promote', { updatedAt: tested.updatedAt })
  const policy = { ...env.store.state.policy, approval: 'all' }
  const compare = (): Promise<Comparison> => admin.call('/quality/compare', { policy })
  const before = await compare()
  const row = before.rows.find((s) => s.id === item.id)!
  for (const result of [row.live, row.candidate]) {
    assert.equal(result.actual, live.type)
    assert.equal(result.passed, true)
    assert.equal(result.approval, true)
    assert.deepEqual(result.calls, [live.type])
  }
  assert.ok(!JSON.stringify(row).includes('SC20260519'))
  await say('停止')
  await say('申请退款')
  await env.reopenWorkspace()
  const { state } = env.store
  const journal = () => structuredClone([state.sessions, state.tasks, state.orders, state.modelUsage])
  const saved = journal()
  await check(promoted)
  const formal = 'bc-' + item.id
  const [run] = await admin.call('/evaluations/run', { ids: [formal] })
  assert.equal(run.actual, live.type)
  assert.equal(run.passed, true)
  assert.deepEqual(run.origin, { kind: 'turn', sessionId, messageId: anchor.id })
  const sandbox = await admin.call('/evaluations/run', { sandbox: { tools: {} } })
  assert.equal(sandbox.find((s: Evaluation) => s.id === formal).actual, live.type)
  const after = await compare()
  assert.equal(after.sampleVersion, before.sampleVersion)
  assert.deepEqual(
    after.rows.find((s) => s.id === item.id),
    row,
  )
  assert.equal(
    after.rows.some((s) => s.id === formal),
    false,
  )
  assert.deepEqual(journal(), saved)
  // A different source text is a different corpus even with identical labels.
  session().messages.find((m) => m.id === first.id)!.text = '请取消订单'
  const changed = await compare()
  assert.notEqual(changed.sampleVersion, before.sampleVersion)
  assert.deepEqual(
    changed.rows.find((s) => s.id === item.id),
    row,
  )
  await admin.call('/quality/apply', { id: after.id }, 409)
  // Relabelling never changes model input, including old promoted rows
  // whose only source reference was the bc- ID.
  const relabelled = { ...run, expected: 'order.query' }
  assert.equal(planEvaluation(state, { ...relabelled, origin: undefined })[0].intent.type, live.type)
  await admin.call('/evaluations', relabelled)
  const [again] = await admin.call('/evaluations/run', { ids: [formal] })
  assert.equal(again.actual, live.type)
  assert.equal(again.passed, false)
  const compared = (await compare()).rows.filter((s) => s.id === item.id || s.id === formal)
  assert.equal(compared.length, 2)
  assert.ok(compared.every((s) => s.live.actual === live.type))
  assert.equal(compared.filter((s) => s.live.passed).length, 1)
})

function fixture(inputs: string[]) {
  const state = seed(false)
  const session: Session = {
    id: 'a',
    agentId: 'mia',
    status: 'active',
    channel: 'chat',
    name: '',
    createdAt: 1,
    updatedAt: 1,
    messages: inputs.map((text, i) => ({ role: 'user', id: 'm' + i, createdAt: 1, text })),
    intents: [],
  }
  state.sessions.push(session)
  const anchor = session.messages.at(-1)!
  const sample: Evaluation = {
    id: 'test',
    agentId: 'mia',
    text: anchor.text,
    expected: 'order.cancel',
    origin: { kind: 'turn', messageId: anchor.id },
  }
  const plan = () => planEvaluation(state, sample)[0]
  return { state, sample, session, anchor, plan }
}

test('只按唯一锚点取前文，独立样本、改写文本和其他智能体不继承历史槽位', () => {
  const { state, sample, session, anchor, plan } = fixture(['取消订单', 'SC20260518'])
  assert.equal(plan().intent.type, 'order.cancel')
  for (const origin of [
    undefined,
    { kind: 'evidence' as const, runId: 't', revision: 'r', sampleId: anchor.id },
  ]) {
    const standalone = planEvaluation(state, { ...sample, origin })[0]
    assert.equal(standalone.intent.type, 'order.query')
  }
  assert.equal(planEvaluation(state, { ...sample, text: 'SC20260519' })[0].intent.type, 'order.query')
  state.agents.push({ ...state.agents[0], id: 'other' })
  assert.equal(planEvaluation(state, { ...sample, agentId: 'other' })[0].intent.type, 'order.query')
  const blocked = () => {
    const p = plan()
    assert.equal(p.intent.status, 'blocked')
    assert.deepEqual(p.calls, [])
  }
  state.sessions.push({ ...session, id: 'b' })
  blocked()
  state.sessions.pop()
  session.pendingReply = { turnId: anchor.id, text: '等待', startedAt: 1 }
  blocked()
  delete session.pendingReply
  session.messages.push({
    role: 'assistant',
    id: 'stream',
    turnId: anchor.id,
    text: '',
    streaming: true,
    createdAt: 2,
  })
  blocked()
  session.messages.pop()
  anchor.role = 'assistant'
  blocked()
  session.messages.pop()
  blocked()
})

test('前文遵循当前候选策略、停止边界、竞争槽位和原轮续接，不重复分派任务', () => {
  const { state, plan } = fixture(['取消订单', 'SC20260518'])
  assert.equal(plan().intent.type, 'order.cancel')
  state.policy.minConfidence = 0.9
  assert.equal(plan().intent.type, 'order.query')
  assert.equal(fixture(['取消订单', '停一下', 'SC20260518']).plan().intent.type, 'order.cancel')
  assert.equal(fixture(['取消订单', '停止', 'SC20260518']).plan().intent.type, 'order.query')
  assert.equal(
    fixture(['取消订单', '申请退款', '不要退款了', 'SC20260518']).plan().intent.type,
    'order.cancel',
  )
  assert.equal(
    fixture(['取消订单，申请退款', '取消订单 SC20260518', 'SC20260519']).plan().intent.type,
    'order.query',
  )
  const reused = fixture(['取消订单 SC20260518', '查物流 SC20260519', '继续取消订单']).plan()
  assert.equal(reused.intent.type, 'order.cancel')
  assert.equal(reused.intent.entities.orderId, 'SC20260518')
  assert.deepEqual(reused.calls, [])
  const resolved = fixture([
    '取消订单 SC20260518',
    '取消订单 SC20260519',
    '继续取消订单',
    'SC20260518',
  ]).plan()
  assert.equal(resolved.intent.type, 'order.cancel')
  assert.equal(resolved.intent.entities.orderId, 'SC20260518')
  assert.deepEqual(resolved.calls, [])
})

test('历史前缀超过预算即阻止评测，不能静默丢掉早期待办', () => {
  const test = (prefix: string[]) => fixture([...prefix, 'SC20260518']).plan()
  const prefix = ['取消订单', ...Array(maxBranchHistory - 1).fill('你好')]
  assert.equal(test(prefix).intent.type, 'order.cancel')
  for (const oversized of [[...prefix, '你好'], Array(9).fill('字'.repeat(12000))]) {
    const result = test(oversized)
    assert.equal(result.intent.status, 'blocked')
    assert.match(result.intent.reason!, /前文过长/)
    assert.deepEqual(result.calls, [])
  }
})

test('同一句补槽跨会话分别回归，沙盒预演、入库、重启和门禁始终使用原始轮次', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const sameText = 'SC20260518'
  const make = async (first: string, expected: string) => {
    const { id: sessionId } = await guest.call('/sessions', {}, 201)
    for (const text of [first, sameText]) await guest.call('/sessions/' + sessionId + '/messages', { text })
    const session = env.store.getSession(sessionId)!
    const anchor = session.messages.findLast((m) => m.role === 'user')!
    assert.equal(session.intents.at(-1)?.type, expected)
    return {
      agentId: 'mia',
      source: { kind: 'turn', sessionId },
      rows: [{ id: anchor.id, text: sameText, expected }],
    }
  }
  const cancel = await make('取消订单', 'order.cancel')
  const refund = await make('申请退款', 'order.refund')
  const collect = '/evaluations/collect'
  const preview = '/evaluations/rehearse'
  const mock = { tools: {} }
  const ids: string[] = []
  const tasks = JSON.stringify(env.store.state.tasks)
  for (const input of [cancel, refund]) {
    const [previewed] = await admin.call(preview, { ...input, sandbox: mock })
    assert.equal(previewed.actual, input.rows[0].expected)
    assert.equal(previewed.contextCount, 1)
    assert.equal(previewed.passed, true)
    const saved = await admin.call(collect, input)
    assert.equal(saved.added, 1)
    const repeated = await admin.call(collect, input)
    assert.equal(repeated.skipped, 1)
    assert.deepEqual(repeated.ids, saved.ids)
    ids.push(...saved.ids)
  }
  assert.equal(new Set(ids).size, 2)
  const edited = { ...cancel, rows: [{ ...cancel.rows[0], text: 'SC20260519', expected: 'order.query' }] }
  const [single] = await admin.call(preview, { ...edited, sandbox: mock })
  assert.equal(single.actual, 'order.query')
  assert.equal(single.contextCount, undefined)
  await admin.call(collect, { ...cancel, rows: refund.rows }, 409)
  await env.reopenWorkspace()
  const results: Evaluation[] = await admin.call('/evaluations/run', { ids })
  assert.deepEqual(
    results.map((r) => r.actual),
    ['order.cancel', 'order.refund'],
  )
  assert.ok(results.every((r) => r.passed))
  for (const [n, input] of [cancel, refund].entries()) {
    assert.deepEqual(results[n].origin, { ...input.source, messageId: input.rows[0].id })
  }
  const { state } = env.store
  const report: Comparison = await admin.call('/quality/compare', {
    policy: { ...state.policy, minConfidence: 0.9 },
  })
  const selected = report.rows.filter((r) => ids.includes(r.id))
  assert.deepEqual(
    selected.map((r) => r.sessionId),
    [cancel.source.sessionId, refund.source.sessionId],
  )
  assert.ok(selected.every((r) => r.change === 'regressed' && r.candidate.actual === 'order.query'))
  assert.equal(JSON.stringify(state.tasks), tasks)
  // A genuinely missing source fails closed even if standalone routing would
  // match a relabelled test. A duplicate ID in another thread cannot repair it.
  const old = env.store.getSession(cancel.source.sessionId)!
  const other = env.store.getSession(refund.source.sessionId)!
  const anchor = old.messages.find((m) => m.id === cancel.rows[0].id)!
  old.messages = old.messages.filter((m) => m !== anchor)
  other.messages.push(anchor)
  const stale = planEvaluation(state, results[0])[0]
  assert.equal(stale.intent.status, 'blocked')
  assert.deepEqual(stale.calls, [])
  assert.equal(planEvaluation(state, results[1])[0].intent.type, 'order.refund')
})

test('同轮从回归收录再转为问题案例，提升复用现有 ID 且复测不双计或覆盖独立修改', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  const text = 'SC20260518'
  for (const message of ['取消订单', text])
    await guest.call('/sessions/' + sessionId + '/messages', { text: message })
  const { id: messageId } = env.store.getSession(sessionId)!.messages.findLast((m) => m.role === 'user')!
  const expected = 'order.cancel'
  const input = {
    source: { kind: 'turn', sessionId },
    agentId: 'mia',
    rows: [{ id: messageId, text, expected }],
  }
  const { ids } = await admin.call('/evaluations/collect', input)
  const [formal] = await admin.call('/evaluations/run', { ids })
  const issue: BadCase = await admin.call(
    '/badcases',
    {
      sessionId,
      messageId,
      expected,
      cause: 'intent',
      owner: '',
      outcome: '',
      notes: '',
      status: 'closed',
    },
    201,
  )
  const path = '/badcases/' + issue.id
  const compare = async () => {
    const report: Comparison = await admin.call('/quality/compare', { policy: env.store.state.policy })
    return report.rows.filter((r) => r.messageId === messageId)
  }
  assert.deepEqual(
    (await compare()).map((r) => r.source),
    ['badcase'],
  )
  const promote = (entry: BadCase, status = 200): Promise<BadCase> =>
    admin.call(path + '/promote', { updatedAt: entry.updatedAt }, status)
  const conflict = await admin.call(path, { updatedAt: issue.updatedAt, expected: 'order.query' })
  await promote(conflict, 409)
  assert.equal((await compare()).length, 2)
  const aligned = await admin.call(path, { updatedAt: conflict.updatedAt, expected })
  const linked = await promote(aligned)
  assert.equal(linked.evaluationId, formal.id)
  assert.deepEqual(await promote(linked), linked)
  assert.deepEqual(await admin.call('/evaluations/collect', input), { ids, added: 0, skipped: 1 })
  await env.reopenWorkspace()
  const { state } = env.store
  assert.equal(state.badCases![0].evaluationId, formal.id)
  assert.deepEqual(
    state.evaluations.filter((e) => e.text === text),
    [formal],
  )
  assert.deepEqual(
    (await compare()).map((r) => r.source),
    ['badcase'],
  )
  assert.equal(state.events.filter((e) => e.type === 'config.badcase.promoted').length, 1)
  const updated = await admin.call(path, { updatedAt: linked.updatedAt, expected: 'order.query' })
  const changed = state.evaluations.find((e) => e.id === formal.id)!
  assert.equal(changed.expected, 'order.query')
  assert.equal(changed.at, undefined)
  assert.equal(changed.actual, undefined)
  assert.equal(changed.passed, undefined)
  assert.deepEqual(changed.origin, formal.origin)
  await admin.call('/evaluations', { ...changed, expected: 'order.refund' })
  await admin.call(path, { updatedAt: updated.updatedAt, expected }, 409)
  await promote(updated, 409)
  assert.equal(state.evaluations.find((e) => e.id === formal.id)?.expected, 'order.refund')
})

test('先按单号再按最近请求撤回后，历史复测不再续接已撤的审批，补号只恢复当前待办', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  const session = () => env.store.getSession(sessionId)!
  async function say(text: string) {
    await guest.call('/sessions/' + sessionId + '/messages', { text })
    return session().messages.findLast((m) => m.role === 'user')!
  }
  await say('取消订单 SC20260518')
  await say('取消订单 SC20260519')
  await say('不要取消订单 SC20260519')
  assert.deepEqual(
    env.store.state.tasks.map((j) => j.status),
    ['cancelled', 'waiting_approval'],
  )
  await say('不要取消订单')
  assert.deepEqual(
    env.store.state.tasks.map((j) => j.status),
    ['cancelled', 'cancelled'],
  )
  const resume = await say('继续取消订单')
  const request = session().intents.at(-1)!
  assert.equal(request.messageId, resume.id)
  assert.equal(request.status, 'missing')
  assert.equal(request.entities.orderId, undefined)
  // Supply a different number. Resuming either withdrawn order must
  // never recreate it, even if the latest request still needs a number.
  const rejected = await say('SC20260519')
  assert.equal(env.store.state.tasks.length, 2)
  assert.match(session().messages.at(-1)!.text, /未重复提交/)
  const suppressed = planEvaluation(env.store.state, {
    id: 'withdrawn',
    agentId: 'mia',
    text: rejected.text,
    expected: 'unknown',
    origin: { kind: 'turn', sessionId, messageId: rejected.id },
  })
  assert.deepEqual(
    suppressed.flatMap((p) => p.calls),
    [],
  )
  const anchor = await say('SC20260520')
  const action = session().intents.at(-1)!
  assert.equal(action.type, 'order.cancel')
  assert.equal(action.resumesId, request.id)
  assert.equal(action.entities.orderId, anchor.text)
  assert.equal(action.status, 'waiting_approval')
  const input = {
    source: { kind: 'turn', sessionId },
    agentId: 'mia',
    rows: [{ id: anchor.id, text: anchor.text, expected: action.type }],
  }
  const { ids } = await admin.call('/evaluations/collect', input)
  await env.reopenWorkspace()
  const { state } = env.store
  const before = structuredClone([state.sessions, state.tasks, state.orders, state.modelUsage])
  const sandbox = { tools: {} }
  const { original } = await admin.call('/evaluations/branch', {
    sessionId,
    messageId: anchor.id,
    inputs: [anchor.text],
    sandbox,
  })
  assert.deepEqual(original.jobs, [{ capabilityId: action.type, status: 'waiting_approval' }])
  const [preview] = await admin.call('/evaluations/rehearse', { ...input, sandbox })
  assert.equal(preview.actual, action.type)
  assert.equal(preview.passed, true)
  const [formal] = await admin.call('/evaluations/run', { ids })
  assert.equal(formal.actual, action.type)
  assert.equal(formal.passed, true)
  const resumed = planEvaluation(state, {
    ...formal,
    text: resume.text,
    origin: { kind: 'turn', sessionId, messageId: resume.id },
  })[0]
  assert.equal(resumed.intent.status, 'missing')
  assert.equal(resumed.intent.entities.orderId, undefined)
  assert.deepEqual(resumed.calls, [])
  const report: Comparison = await admin.call('/quality/compare', {
    policy: { ...state.policy, approval: 'all' },
  })
  const row = report.rows.find((r) => r.id === formal.id)!
  for (const result of [row.live, row.candidate]) {
    assert.equal(result.actual, action.type)
    assert.deepEqual(result.calls, [action.type])
    assert.equal(result.approval, true)
    assert.equal(result.passed, true)
  }
  assert.deepEqual([state.sessions, state.tasks, state.orders, state.modelUsage], before)
})
