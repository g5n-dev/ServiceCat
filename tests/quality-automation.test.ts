import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { credential, environment } from './httpFixture.ts'
import {
  defaultAutomation,
  type AutomationConfig,
  type AutomationState,
  type InspectionPreview,
} from '../qualityConfig.ts'
import type { State } from '../shared.ts'

const path = '/quality/automation'
const preview = path + '/preview'
const run = path + '/run'
const make = (changes: Partial<AutomationConfig> = {}) => ({ ...defaultAutomation, ...changes })

test('默认关闭，按角色和租户隔离，校验抽检和指标范围，过期版本不能保存或触发', async (t) => {
  const { admin, guest, account, browser } = await environment(t)
  const op = await account('operator')
  const initial = await admin.call(path)
  assert.deepEqual(initial, { revision: 0, config: defaultAutomation, runs: [] })
  for (const user of [guest, await account('customer'), await account('agent')]) {
    await user.call(path, undefined, 403)
    await user.call(path, initial, 403)
    await user.call(preview, { config: initial.config }, 403)
    await user.call(run, { revision: 0 }, 403)
  }
  for (const patch of [
    { sampleRate: 0 },
    { confidence: 101 },
    { lookbackHours: 721 },
    { latencyMs: -1 },
    { intervalMinutes: 0 },
    { intervalMinutes: 0.5 },
    { rules: ['slow', 'slow'] },
    { rules: [] },
    { rules: ['other'] },
    { enabled: true, inspect: false, retest: false },
    { thresholds: { ...defaultAutomation.thresholds, minSamples: 0 } },
    { thresholds: { ...defaultAutomation.thresholds, maxCallsPerCase: 1001 } },
    { reportId: randomUUID() },
    { apply: true },
  ])
    await op.call(path, { config: { ...defaultAutomation, ...patch }, revision: 0 }, 400)
  assert.deepEqual(await op.call(path), initial)
  const config = make({ enabled: true, intervalMinutes: 5 })
  const saved = await op.call(path, { config, revision: 0 })
  assert.equal(saved.revision, 1)
  assert.equal(saved.updatedBy, 'operator')
  assert.ok(saved.nextAt > Date.now())
  await admin.call(path, { config: make(), revision: 0 }, 409)
  await admin.call(run, { revision: 0 }, 409)
  assert.deepEqual(await admin.call(path), saved)
  const password = credential()
  await admin.call('/tenants', { slug: 'audit', name: '独立租户', password }, 201)
  const tenant = browser(false, 'audit')
  await tenant.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await tenant.call(path), initial)
  await tenant.call(run, { revision: 0 })
  assert.deepEqual(await admin.call(path), saved)
  assert.equal((await guest.call('/state')).qualityAutomation, undefined)
})

test('预演按时间和稳定样本筛选，排除示例、通过、已收录、纯附件和生成中轮次，不写入任何数据', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  const session = store.getSession(id)!
  const now = Date.now()
  for (let n = 0; n < 11; n++) {
    const turnId = randomUUID()
    const text = n === 10 ? '' : '待核对的用户提问' + n
    const createdAt = now - (n === 9 ? 7200000 : n)
    session.messages.push({ id: turnId, turnId, role: 'user', createdAt, text })
    session.intents.push({
      id: randomUUID(),
      messageId: turnId,
      type: 'unknown',
      status: 'unknown',
      revision: 1,
      risk: 'low',
      entities: {},
      confidence: 0.1,
      createdAt,
    })
    if (n === 7) session.pendingReply = { turnId, startedAt: now, text: '还在处理' }
    if (n === 8)
      session.messages.push({
        id: randomUUID(),
        turnId,
        role: 'assistant',
        text: '...',
        createdAt,
        streaming: true,
      })
    if (n === 10)
      session.messages.at(-1)!.attachments = [
        { name: '附件', mime: 'text/plain', url: 'data:text/plain;base64,QQ==' },
      ]
  }
  store.state.sessions.push({ ...structuredClone(session), id: randomUUID(), demo: true })
  store.save(true)
  await admin.call('/quality/review', {
    sessionId: id,
    messageId: session.messages[5].id,
    action: 'pass',
    expectedAt: null,
  })
  await admin.call(
    '/badcases',
    {
      sessionId: id,
      messageId: session.messages[6].id,
      expected: 'unknown',
      cause: 'intent',
      status: 'open',
      notes: '',
      outcome: '',
      owner: '',
    },
    201,
  )
  const before = await admin.call('/state')
  const config = make({
    autoCollect: true,
    sampleRate: 50,
    rules: ['lowConfidence', 'unmatched'],
    lookbackHours: 1,
  })
  const rows: InspectionPreview = await admin.call(preview, { config })
  assert.equal(rows.eligible, 5)
  assert.equal(rows.sampled, 3)
  assert.equal(rows.matched, 3)
  assert.ok(rows.hits.every((h) => h.sessionId === id && /[0-4]$/.test(h.text) && !h.caseId))
  assert.deepEqual(rows.hits[0].reasons, ['lowConfidence', 'unmatched'])
  assert.deepEqual(await admin.call(preview, { config }), rows)
  assert.deepEqual(await admin.call(preview, { config: { ...config, inspect: false } }), {
    eligible: 0,
    sampled: 0,
    matched: 0,
    hits: [],
  })
  assert.deepEqual(await admin.call('/state'), before)
})

test('异常、拦截、打断和严格阈值；手动运行默认仅记录，不误收录或改动业务', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC404404' })
  store.emit('runtime.interrupted', id, { generation: true })
  const generated = store.state.events.find((e) => e.type === 'response.generated')!
  generated.data.durationMs = 1000
  store.getSession(id)!.intents[0].confidence = 0.9
  store.save()
  const config = make({
    rules: ['blocked', 'failure', 'slow', 'lowConfidence', 'interrupted'],
    latencyMs: 1000,
    confidence: 90,
  })
  const first = await admin.call(preview, { config })
  assert.deepEqual(first.hits[0].reasons, ['failure', 'interrupted'])
  const next = await admin.call(preview, { config: { ...config, latencyMs: 999, confidence: 91 } })
  assert.deepEqual(next.hits[0].reasons, ['failure', 'slow', 'lowConfidence', 'interrupted'])
  await admin.call('/policy', { ...store.state.policy, minConfidence: 1 })
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  const before: State = await admin.call('/state')
  const saved = await admin.call(path, { revision: 0, config })
  const result: AutomationState = await admin.call(run, { revision: saved.revision })
  assert.equal(result.runs[0].matched, 2)
  assert.ok(result.runs[0].hits.some((h) => h.reasons.includes('blocked')))
  assert.equal(result.runs[0].collected, 0)
  assert.equal(result.nextAt, undefined)
  const after: State = await admin.call('/state')
  for (const key of ['sessions', 'policy', 'tasks', 'orders', 'badCases', 'versions', 'modelUsage'] as const)
    assert.deepEqual(after[key], before[key])
})

test('自动收录、报告和运行结果同事务提交，未标注案例不可复测或转正，人工标注后纳入，不重复收录', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const op = await env.account('operator')
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '我想了解一种未覆盖的新业务' })
  const config = make({ autoCollect: true, retest: true })
  const { revision } = await op.call(path, { config, revision: 0 })
  const before: State = await admin.call('/state')
  const save = env.store.saveExperiment
  env.store.saveExperiment = () => {
    throw new Error('模拟写入失败')
  }
  try {
    await op.call(run, { revision }, 400)
    assert.deepEqual(await admin.call('/state'), before)
  } finally {
    env.store.saveExperiment = save
  }
  const stream = await admin.events()
  try {
    await stream.read()
    const result: AutomationState = await op.call(run, { revision })
    const first = result.runs[0]
    assert.equal(first.collected, 1)
    assert.equal(first.operator, 'operator')
    const { data } = await stream.read()
    assert.deepEqual(data.qualityAutomation, result)
    assert.equal(data.policyReports[0].id, first.reportId)
    assert.equal(data.policyReports[0].total, before.evaluations.length)
    assert.equal(data.policyReports[0].excluded, 1)
    const issue = data.badCases[0]
    assert.equal(issue.id, first.hits[0].caseId)
    assert.deepEqual(issue.autoReasons, ['unmatched'])
    assert.equal(issue.expected, '')
    assert.equal(issue.observed, 'unknown')
    const casePath = '/badcases/' + issue.id
    await op.call(casePath + '/promote', { updatedAt: issue.updatedAt }, 400)
    await op.call(casePath + '/retest', { updatedAt: issue.updatedAt }, 400)
    await op.call(casePath, { updatedAt: issue.updatedAt, expected: 'knowledge.query' })
    const again = await op.call(run, { revision })
    assert.equal(again.runs[0].collected, 0)
    const after: State = await admin.call('/state')
    assert.equal(after.badCases!.length, 1)
    assert.equal(after.policyReports![0].total, before.evaluations.length + 1)
    assert.equal(after.policyReports![0].excluded, 0)
    assert.equal(after.events.filter((e) => e.type === 'config.automation.ran').length, 2)
    for (const key of ['sessions', 'policy', 'tasks', 'orders', 'versions', 'modelUsage'] as const)
      assert.deepEqual(after[key], before[key])
  } finally {
    await stream.cancel()
  }
})

test('备选报告归档后仍用快照复测，重启处理逾期定时器一次，停用后不再触发', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const before: State = await admin.call('/state')
  const policy = { ...before.policy, approval: 'all' }
  const report = await admin.call('/quality/compare', { policy, name: '审批加强' })
  const config = make({
    enabled: true,
    inspect: false,
    retest: true,
    reportId: report.id,
    intervalMinutes: 1,
  })
  const saved = await admin.call(path, { config, revision: 0 })
  assert.deepEqual(saved.candidate, policy)
  for (let n = 0; n < 20; n++) await admin.call(run, { revision: saved.revision })
  assert.ok(!env.store.state.policyReports?.some((r) => r.id === report.id))
  assert.equal(env.store.getExperiment(report.id)?.id, report.id)
  // Move a persisted deadline into the past rather than using a fake timer.
  env.store.state.qualityAutomation!.nextAt = Date.now() - 600000
  await env.reopenWorkspace()
  const end = Date.now() + 2000
  const read = (): Promise<AutomationState> => admin.call(path)
  let recovered = await read()
  while (recovered.runs[0].source !== 'scheduled' && Date.now() < end) {
    await delay(10)
    recovered = await read()
  }
  assert.equal(recovered.runs.length, 20)
  assert.equal(recovered.runs.filter((r) => r.source === 'scheduled').length, 1)
  assert.ok(recovered.nextAt! > Date.now())
  const latest = env.store.getExperiment(recovered.runs[0].reportId!)!
  assert.equal(latest.source, 'scheduled')
  assert.equal(latest.name, '审批加强')
  assert.equal(latest.parentId, report.id)
  assert.deepEqual(latest.candidate, policy)
  assert.equal(latest.appliedAt, undefined)
  assert.deepEqual(env.store.state.policy, before.policy)
  await env.reopenWorkspace()
  assert.deepEqual(await read(), recovered)
  env.store.state.qualityAutomation!.nextAt = Date.now() + 300
  await env.reopenWorkspace()
  const disabled = await admin.call(path, {
    config: { ...config, enabled: false },
    revision: recovered.revision,
  })
  assert.equal(disabled.nextAt, undefined)
  assert.deepEqual(disabled.runs[0].config, config)
  await delay(350)
  assert.deepEqual(await read(), disabled)
  assert.equal(env.store.state.tasks.length, 0)
})

test('候选策略绑定的智能体已删除时，保留失败状态并继续下次调度，不回退执行其他策略', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const initial: State = await admin.call('/state')
  const agentId = 'temporary-agent'
  await admin.call('/agents', { ...initial.agents[0], id: agentId })
  const report = await admin.call('/quality/compare', { policy: { ...initial.policy, agentId } })
  const config = make({ enabled: true, inspect: false, retest: true, reportId: report.id })
  const { revision } = await admin.call(path, { revision: 0, config })
  await admin.call('/agents/' + agentId, undefined, 200, 'DELETE')
  const failed: AutomationState = await admin.call(run, { revision })
  assert.match(failed.runs[0].error!, /复测失败/)
  assert.equal(failed.runs[0].reportId, undefined)
  assert.ok(failed.nextAt! > Date.now())
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call(path), failed)
  assert.equal(env.store.state.policyReports!.length, 1)
})

test('单次批量收录有上限，下一次继续剩余轮次，预览和历史只保留短摘要', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  const session = store.getSession(id)!
  const createdAt = Date.now()
  for (let n = 0; n < 102; n++) {
    const messageId = randomUUID()
    session.messages.push({ id: messageId, role: 'user', text: '新业务'.repeat(60) + n, createdAt })
    session.intents.push({
      id: randomUUID(),
      messageId,
      type: 'unknown',
      status: 'unknown',
      revision: 1,
      risk: 'low',
      entities: {},
      confidence: 0,
      createdAt,
    })
  }
  store.save(true)
  const config = make({ autoCollect: true })
  const dry: InspectionPreview = await admin.call(preview, { config })
  assert.equal(dry.hits.length, 20)
  assert.ok(dry.hits.every((h) => h.text.length === 160 && !h.caseId))
  const { revision } = await admin.call(path, { config, revision: 0 })
  for (const [matched, collected] of [
    [102, 100],
    [2, 2],
    [0, 0],
  ]) {
    const report: AutomationState = await admin.call(run, { revision })
    assert.equal(report.runs[0].matched, matched)
    assert.equal(report.runs[0].collected, collected)
    assert.equal(report.runs[0].hits.length, Math.min(20, matched))
  }
  assert.equal(store.state.badCases!.length, 102)
  assert.equal(new Set(store.state.badCases!.map((c) => c.messageId)).size, 102)
  assert.ok(store.state.badCases!.every((c) => c.text.length > 160))
})
