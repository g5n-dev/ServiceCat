import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Comparison } from '../quality.ts'
import type { State } from '../shared.ts'
import { defaultAutomation, defaultThresholds, type Thresholds } from '../qualityConfig.ts'
import { buildExperiment, runExperiment } from '../server/quality.ts'
import { openStore } from '../server/store.ts'
import { environment, credential } from './httpFixture.ts'

const reports = '/quality/reports/'
const run = '/quality/compare'
const apply = '/quality/apply'

test('实验保留去重样本、原轮次、高亮差异和重评关系，重启后不重新推断历史', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + sessionId + '/messages', { text: '帮我查一下昨天的订单' })
  const initial: State = await admin.call('/state')
  const messageId = initial.sessions[0].messages[0].id
  const issue = await operator.call(
    '/badcases',
    {
      sessionId,
      messageId,
      expected: 'order.query',
      cause: 'intent',
      status: 'open',
      outcome: '',
      owner: '',
      notes: '',
    },
    201,
  )
  await operator.call('/badcases/' + issue.id + '/promote', { updatedAt: issue.updatedAt })
  const stream = await operator.events()
  const policy = { ...initial.policy, minConfidence: 1 }
  let report: Comparison
  try {
    await stream.read()
    report = await operator.call(run, { policy, name: '  提升置信度  ' })
    let patch
    do {
      patch = (await stream.read()).data
    } while (patch.policyReports?.[0]?.id !== report.id)
    assert.ok(!('rows' in patch.policyReports[0]))
  } finally {
    await stream.cancel()
  }
  assert.equal(report.name, '提升置信度')
  assert.equal(report.source, 'manual')
  assert.equal(report.operator, 'operator')
  assert.equal(report.total, initial.evaluations.length + 1)
  assert.match(report.sampleVersion!, /^[0-9a-f]{12}$/)
  assert.ok(report.regressed > 0)
  const row = report.rows.find((r) => r.id === issue.id)!
  assert.equal(row.agentName, initial.agents.find((a) => a.id === row.agentId)?.name)
  assert.equal(row.sessionId, sessionId)
  assert.equal(row.messageId, messageId)
  assert.equal(row.change, 'regressed')
  const repeat: Comparison = await operator.call(run, { policy: initial.policy, parentId: report.id })
  assert.equal(repeat.parentId, report.id)
  assert.equal(repeat.sampleVersion, report.sampleVersion)
  assert.ok(!('rows' in (await admin.call('/state')).policyReports[0]))
  await admin.call('/evaluations', {
    id: randomUUID(),
    agentId: 'mia',
    text: '转人工客服',
    expected: 'human.transfer',
  })
  await reopenWorkspace()
  assert.deepEqual(await operator.call(reports + report.id), report)
  assert.deepEqual(await admin.call(reports + repeat.id), repeat)
  assert.notEqual((await admin.call(run, { policy })).sampleVersion, report.sampleVersion)
  await operator.call(apply, { id: repeat.id }, 409)
})

test('报告与重评来源隔离租户、权限和旧版摘要，禁止客户端伪造自动化来源与指标', async (t) => {
  const { admin, account, guest, browser, store, reopenWorkspace } = await environment(t)
  const policy = store.state.policy
  const { id } = await admin.call(run, { policy })
  const agent = await account('agent')
  await agent.call(reports + id, undefined, 403)
  await guest.call(reports + id, undefined, 403)
  const slug = 'experiment-test'
  const password = credential()
  await admin.call('/tenants', { slug, password, name: '隔离租户' }, 201)
  const other = browser(false, slug)
  await other.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await other.call('/quality/reports'), { reports: [] })
  await other.call(reports + id, undefined, 404)
  await other.call(run, { policy, parentId: id }, 404)
  await other.call(apply, { id }, 409)
  await admin.call(run, { policy, source: 'scheduled' }, 400)
  await admin.call(run, { policy, thresholds: {} }, 400)
  await admin.call(run, { policy, name: 'a'.repeat(81) }, 400)
  const legacy = { ...store.state.policyReports![0], id: randomUUID(), at: Date.now() - 60000 }
  store.state.policyReports!.push(legacy)
  store.save()
  await reopenWorkspace()
  assert.deepEqual(
    (await admin.call('/quality/reports')).reports.map((r: Comparison) => r.id),
    [id, legacy.id],
  )
  assert.match((await admin.call(reports + legacy.id, undefined, 404)).error, /仅有摘要/)
  await admin.call(apply, { id: legacy.id }, 409)
  assert.equal((await admin.call(run, { policy, parentId: legacy.id })).parentId, legacy.id)
})

async function configure(
  admin: Awaited<ReturnType<typeof environment>>['admin'],
  overrides: Partial<Thresholds>,
  reportId?: string,
) {
  const endpoint = '/quality/automation'
  const { revision } = await admin.call(endpoint)
  const thresholds = { ...defaultThresholds, ...overrides }
  await admin.call(endpoint, {
    revision,
    config: { ...defaultAutomation, thresholds, inspect: false, retest: true, reportId },
  })
  return thresholds
}

test('六个指标按实际原值比较，通过率合格仍受门槛限制，改阈值需重评，应用备份重启保留', async (t) => {
  const { admin, store, reopenWorkspace } = await environment(t)
  const { state } = store
  const policy = { ...state.policy, approval: 'all' }
  const limits = await configure(admin, { maxApprovalRate: 0, maxBlockedRate: 100, maxCallsPerCase: 0.01 })
  const failed: Comparison = await admin.call(run, { policy })
  assert.equal(failed.total, failed.next.passed)
  assert.deepEqual(failed.thresholds, limits)
  const metrics = Object.fromEntries(failed.checks!.map((check) => [check.key, check]))
  assert.equal(failed.checks?.length, 6)
  assert.equal(metrics.minPassRate.actual, 100)
  assert.equal(metrics.maxRegressions.actual, 0)
  assert.equal(metrics.minSamples.actual, failed.total)
  assert.equal(metrics.maxBlockedRate.actual, (failed.next.blocked * 100) / failed.total)
  assert.equal(metrics.maxApprovalRate.actual, (failed.next.approval * 100) / failed.total)
  assert.equal(metrics.maxCallsPerCase.actual, failed.next.calls / failed.total)
  assert.equal(metrics.maxCallsPerCase.passed, false)
  assert.equal(metrics.maxApprovalRate.passed, false)
  assert.match((await admin.call(apply, { id: failed.id }, 409)).error, /指标阈值/)
  await configure(admin, {}, failed.id)
  const { runs } = await admin.call('/quality/automation/run', {
    revision: state.qualityAutomation!.revision,
  })
  const stale: Comparison = await admin.call(reports + runs[0].reportId)
  assert.equal(stale.parentId, failed.id)
  assert.equal(stale.sampleVersion, failed.sampleVersion)
  assert.deepEqual(stale.candidate, failed.candidate)
  assert.deepEqual(stale.thresholds, defaultThresholds)
  await configure(admin, { maxApprovalRate: 100 })
  assert.match((await admin.call(apply, { id: stale.id }, 409)).error, /重新评测/)
  const good = await admin.call(run, { policy })
  assert.deepEqual(await admin.call(reports + failed.id), failed)
  await reopenWorkspace()
  await admin.call(apply, { id: good.id })
  await reopenWorkspace()
  const after = await admin.call(reports + good.id)
  assert.ok(after.appliedAt)
  assert.deepEqual(after, { ...good, appliedAt: after.appliedAt })
  const current = await admin.call('/state')
  assert.equal(current.policy.approval, 'all')
  assert.equal(current.versions[0].policy.approval, 'write')
  await admin.call(apply, { id: good.id }, 409)
})

test('未标注自动案例仅计入排除数，空集和回归失败不因禁用指标而允许应用', async (t) => {
  const { admin, store } = await environment(t)
  const { state } = store
  const policy = { ...state.policy, minConfidence: 1 }
  state.badCases = [
    {
      id: randomUUID(),
      agentId: 'mia',
      text: '待标注问题',
      expected: '',
      observed: 'unknown',
      cause: 'other',
      owner: '',
      outcome: '',
      notes: '',
      status: 'open',
      autoReasons: ['unmatched'],
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'system',
      updatedBy: 'system',
    },
  ]
  await configure(admin, { minPassRate: null, minSamples: null, maxRegressions: null })
  const failed = await admin.call(run, { policy })
  assert.equal(failed.total, state.evaluations.length)
  assert.equal(failed.excluded, 1)
  assert.deepEqual(failed.checks, [])
  assert.ok(failed.regressed)
  await admin.call(apply, { id: failed.id }, 409)
  state.evaluations = []
  const empty = await admin.call(run, { policy })
  assert.equal(empty.total, 0)
  await admin.call(apply, { id: empty.id }, 409)
  await configure(admin, {})
  const checked: Comparison = await admin.call(run, { policy })
  assert.deepEqual(
    checked.checks?.find((c) => c.key === 'minPassRate'),
    {
      key: 'minPassRate',
      limit: 100,
      actual: null,
      passed: false,
    },
  )
  assert.deepEqual(
    checked.checks?.find((c) => c.key === 'maxRegressions'),
    {
      key: 'maxRegressions',
      limit: 0,
      actual: null,
      passed: false,
    },
  )
  state.badCases[0].expected = 'unknown'
  const labeled = await admin.call(run, { policy })
  assert.equal(labeled.total, 1)
  assert.equal(labeled.excluded, 0)
  assert.notEqual(labeled.sampleVersion, empty.sampleVersion)
})

test('历史可查询、追溯及重评，归档后不能直接应用，应用时间跨重启保留', async (t) => {
  const { admin, guest, store, reopenWorkspace } = await environment(t)
  const policy = store.state.policy
  const first = await admin.call(run, { policy })
  await admin.call(apply, { id: first.id })
  const applied = await admin.call(reports + first.id)
  const second = await admin.call(run, { policy })
  for (let i = 0; i < 20; i++) runExperiment(store, { policy, operator: 'system', source: 'scheduled' })
  await reopenWorkspace()
  const list = '/quality/reports'
  await guest.call(list, undefined, 403)
  const { reports: history } = await admin.call(list)
  assert.equal(history.length, 22)
  assert.equal(history.at(-1).appliedAt, applied.appliedAt)
  assert.equal(history.at(-2).id, second.id)
  assert.ok(history.every((r: Comparison) => !('rows' in r)))
  assert.deepEqual(history.slice(0, 20), (await admin.call('/state')).policyReports)
  assert.deepEqual(await admin.call(reports + first.id), applied)
  assert.deepEqual(await admin.call(reports + second.id), second)
  await admin.call(apply, { id: second.id }, 409)
  assert.equal((await admin.call(run, { policy, parentId: second.id })).parentId, second.id)
})

test('自动触发和摘要、审计、完整报告同事务，故障回滚，达到天数或容量上限时清理归档', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-experiments-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  t.after(() => {
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const options = { policy: store.state.policy, source: 'scheduled' as const, operator: 'system' }
  const first = buildExperiment(store, options)
  assert.equal(store.getExperiment(first.id), undefined)
  store.saveExperiment(first)
  assert.equal(store.getExperiment(first.id)?.source, 'scheduled')
  for (let i = 0; i < 19; i++) runExperiment(store, options)
  const previous = structuredClone(store.state.policyReports)
  const auditCount = store.state.events.length
  const persisted = () =>
    db
      .prepare('SELECT id FROM policy_experiments ORDER BY rowid DESC')
      .all()
      .map((r) => r.id)
  db.exec("CREATE TRIGGER fail_test BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  assert.throws(() => runExperiment(store, options), /write failed/)
  assert.equal(store.state.events.length, auditCount)
  assert.deepEqual(store.state.policyReports, previous)
  assert.deepEqual(
    persisted(),
    previous!.map((r) => r.id),
  )
  const versions = store.state.versions.length
  assert.throws(() => store.applyExperiment(first, 'admin'), /write failed/)
  assert.equal(store.state.versions.length, versions)
  assert.equal(store.getExperiment(first.id)?.appliedAt, undefined)
  db.exec('DROP TRIGGER fail_test')
  const last = runExperiment(store, options)
  assert.equal(store.state.events.length, auditCount + 1)
  assert.equal(store.state.policyReports!.length, 20)
  assert.deepEqual(persisted(), [last.id, ...previous!.map((r) => r.id)])
  assert.equal(store.getExperiment(first.id)?.id, first.id)
  db.exec('UPDATE experiment_summaries SET at=0')
  store.trim()
  assert.equal(store.getExperiment(first.id), undefined)
  assert.equal(persisted().length, 20)
  db.exec(`UPDATE experiment_summaries SET at=unixepoch()*1000;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1981)
    INSERT INTO experiment_summaries(id,at,body) SELECT 'seed-'||i,unixepoch()*1000,'{}' FROM n`)
  // Move the initially protected rows out of the current window.
  for (let i = 0; i < 20; i++) runExperiment(store, options)
  store.trim()
  assert.equal(db.prepare('SELECT count(*) AS n FROM experiment_summaries').get()!.n, 2000)
  assert.equal(persisted().length, 20)
})
