import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Policy, State } from '../shared.ts'
import type { Comparison } from '../quality.ts'
import {
  defaultReleaseConfig,
  type ReleaseCheck,
  type ReleaseConfig,
  type ReleaseRequest,
} from '../release.ts'
import { defaultAutomation } from '../qualityConfig.ts'
import { credential, environment } from './httpFixture.ts'

const path = '/quality/release/'
const rollback = (id: string) => '/versions/' + id + '/rollback'

async function workspace(t: TestContext) {
  const env = await environment(t)
  const { admin } = env
  const operator = await env.account('operator')
  const live = (): Promise<State> => admin.call('/state')
  const initial = await live()
  const candidate: Policy = { ...initial.policy, approval: 'all' }
  const compare = (policy = candidate): Promise<Comparison> => operator.call('/quality/compare', { policy })
  const configure = async (patch: Partial<ReleaseConfig> = {}): Promise<ReleaseConfig> => {
    const current = (await live()).release?.config ?? defaultReleaseConfig
    const next = { ...current, enabled: true, ...patch }
    const saved = await admin.call(path + 'config', next)
    assert.deepEqual(saved, { ...next, version: current.version + 1 })
    return saved
  }
  const submit = (reportId: string, version: number, author = operator): Promise<ReleaseRequest> =>
    author.call(path + 'submit', { reportId, note: '提高审批要求', version })
  const checks = async (reportId: string) => {
    const { checks }: { checks: ReleaseCheck[] } = await operator.call(path + 'check', { reportId })
    return Object.fromEntries(checks.map((c) => [c.key, c])) as Record<ReleaseCheck['key'], ReleaseCheck>
  }
  const publish = (id: string): Promise<ReleaseRequest> => operator.call(path + 'publish', { id })
  return { ...env, operator, live, initial, candidate, compare, configure, submit, checks, publish }
}

test('默认工作空间沿用策略直存、报告应用、创建版本与回滚', async (t) => {
  const { operator, live, initial, candidate, compare } = await workspace(t)
  const direct = { ...initial.policy, allowPredict: false }
  await operator.call('/policy', direct)
  assert.deepEqual((await live()).policy, direct)
  const saved = await operator.call('/versions', { note: '上线前留档' })
  assert.deepEqual(saved.policy, direct)
  const report = await compare()
  assert.equal(report.next.passed, report.total)
  await operator.call('/quality/apply', { id: report.id })
  const updated = await live()
  assert.deepEqual(updated.policy, candidate)
  assert.deepEqual(updated.versions[0].policy, direct)
  await operator.call(rollback(saved.id), {})
  assert.deepEqual((await live()).policy, direct)
})

test('启用后管理员和运营都不能绕过门禁，配置有版本及边界保护，重启后仍强制执行', async (t) => {
  const { admin, operator, initial, candidate, configure, compare, live, reopenWorkspace } =
    await workspace(t)
  const report = await compare()
  const next = { ...defaultReleaseConfig, enabled: true }
  await operator.call(path + 'config', next, 403)
  for (const invalid of [
    { minSamples: 0 },
    { minSamples: 10001 },
    { minImproved: -1 },
    { minImproved: 0.5 },
    { maxOpenCases: -1 },
    { maxAgeHours: 0 },
    { maxAgeHours: 721 },
    { enabled: 'false' },
  ]) {
    await admin.call(path + 'config', { ...next, ...invalid }, 400)
  }
  const saved = await configure({ maxOpenCases: 0 })
  await admin.call(path + 'config', next, 409)
  await reopenWorkspace()
  assert.deepEqual((await live()).release?.config, saved)
  for (const actor of [operator, admin]) {
    await actor.call('/policy', candidate, 409)
    await actor.call('/quality/apply', { id: report.id }, 409)
    await actor.call(rollback(initial.versions[0].id), {}, 409)
    await actor.call(path + 'submit', { reportId: report.id, version: 0, note: '旧配置' }, 409)
    await actor.call(
      path + 'submit',
      { reportId: report.id, version: saved.version, note: '文'.repeat(301) },
      400,
    )
  }
  const now = await live()
  assert.deepEqual(now.policy, initial.policy)
  assert.deepEqual(now.versions, initial.versions)
  assert.deepEqual(now.release?.requests, [])
  assert.equal((await admin.call('/quality/reports/' + report.id)).appliedAt, undefined)
})

test('样本门槛按去重后的正式用例和已标注 Badcase 计算，未关闭问题独立阻止发布', async (t) => {
  const { admin, operator, initial, configure, compare, checks, submit, publish, live } = await workspace(t)
  const size = initial.evaluations.length + 1
  const issue = await operator.call(
    '/badcases',
    {
      agentId: 'mia',
      text: '查订单 SC20260519',
      expected: 'order.query',
      cause: 'intent',
      owner: '',
      outcome: '',
      notes: '',
      status: 'open',
    },
    201,
  )
  const edit = '/badcases/' + issue.id
  await operator.call(edit + '/promote', { updatedAt: issue.updatedAt })
  const gate = await configure({
    minSamples: size + 1,
    minImproved: 1,
    maxOpenCases: 0,
    requireApproval: false,
  })
  const report = await compare()
  assert.equal(report.total, size)
  assert.equal(report.next.passed, size)
  const first = await checks(report.id)
  assert.deepEqual(first.samples, { key: 'samples', actual: size, limit: size + 1, passed: false })
  assert.deepEqual(first.improved, { key: 'improved', actual: 0, limit: 1, passed: false })
  assert.deepEqual(first.cases, { key: 'cases', actual: 1, limit: 0, passed: false })
  assert.ok(first.regression.passed)
  await operator.call(path + 'submit', { reportId: report.id, note: '样本不足', version: gate.version }, 409)
  const config = await configure({ minSamples: size, minImproved: 0 })
  await operator.call(
    path + 'submit',
    { reportId: report.id, note: '问题未关闭', version: config.version },
    409,
  )
  const update = async (status: string) => {
    const [latest] = await operator.call('/badcases')
    await operator.call(edit, { updatedAt: latest.updatedAt, status })
  }
  await update('closed')
  assert.ok(Object.values(await checks(report.id)).every((c) => c.passed))
  const request = await submit(report.id, config.version)
  assert.equal(request.status, 'approved')
  await update('review')
  await admin.call(path + 'publish', { id: request.id }, 409)
  assert.deepEqual((await live()).policy, initial.policy)
  await update('closed')
  assert.equal((await publish(request.id)).status, 'published')
})

test('未改动策略、回归失败、自动化指标超限都会阻止提交', async (t) => {
  const { admin, operator, initial, compare, configure, checks } = await workspace(t)
  const { version } = await configure()
  const automation = await admin.call('/quality/automation')
  await admin.call('/quality/automation', {
    revision: automation.revision,
    config: { ...defaultAutomation, thresholds: { ...defaultAutomation.thresholds, maxApprovalRate: 0 } },
  })
  const unchanged = await compare(initial.policy)
  const failed = await compare({ ...initial.policy, minConfidence: 1 })
  const limited = await compare()
  assert.equal((await checks(unchanged.id)).changed.passed, false)
  assert.ok(failed.next.passed < failed.total)
  assert.equal((await checks(failed.id)).regression.passed, false)
  assert.equal(limited.next.passed, limited.total)
  assert.equal((await checks(limited.id)).metrics.passed, false)
  for (const report of [unchanged, failed, limited]) {
    await operator.call(path + 'submit', { reportId: report.id, note: '不达标', version }, 409)
  }
})

test('审批、发布、复验、回滚各自留痕，备份与报告应用时间可恢复且不得重复发布', async (t) => {
  const { operator, admin, initial, candidate, live, compare, configure, submit, publish, reopenWorkspace } =
    await workspace(t)
  const { version } = await configure()
  const report = await compare()
  const pending = await submit(report.id, version)
  const { id } = pending
  assert.equal(pending.status, 'pending')
  assert.equal(pending.createdBy, 'operator')
  assert.equal(pending.configVersion, version)
  assert.deepEqual(pending.candidate, candidate)
  assert.deepEqual(pending.baseline, initial.policy)
  assert.equal(pending.note, '提高审批要求')
  assert.equal(pending.creatorId, (await operator.call('/auth/me')).user.id)
  await admin.call(path + 'submit', { reportId: report.id, note: '重复提交', version }, 409)
  await operator.call(path + 'approve', { id, note: '本人审' }, 403)
  await admin.call(path + 'publish', { id }, 409)
  await reopenWorkspace()
  assert.deepEqual((await live()).release?.requests[0], pending)
  const review = await admin.call(path + 'approve', { id, note: '已核对指标' })
  assert.equal(review.status, 'approved')
  assert.equal(review.reviewedBy, 'admin')
  assert.equal(review.reviewNote, '已核对指标')
  assert.ok(review.reviewedAt >= pending.createdAt)
  assert.deepEqual((await live()).policy, initial.policy)
  await admin.call(path + 'approve', { id, note: '重复审批' }, 409)
  const published = await publish(id)
  assert.equal(published.status, 'published')
  assert.equal(published.publishedBy, 'operator')
  assert.ok(published.publishedAt! >= review.reviewedAt)
  await admin.call(path + 'publish', { id }, 409)
  await reopenWorkspace()
  const after = await live()
  assert.deepEqual(after.policy, candidate)
  assert.deepEqual(after.release?.requests[0], published)
  assert.equal(after.versions.length, initial.versions.length + 1)
  assert.equal(after.versions[0].id, published.backupId)
  assert.deepEqual(after.versions[0].policy, initial.policy)
  assert.ok((await admin.call('/quality/reports/' + report.id)).appliedAt)
  const verified = await operator.call(path + 'verify', { id })
  assert.equal(verified.status, 'verified')
  assert.equal(verified.verifiedPassed, report.total)
  assert.equal(verified.verifiedTotal, report.total)
  assert.equal(verified.verifiedBy, 'operator')
  assert.ok(verified.verifiedAt >= published.publishedAt!)
  // Reverting this policy must not discard unrelated edits after publication.
  const agent = { ...after.agents[0], description: '上线后调整了智能体说明' }
  await operator.call('/agents', agent)
  await admin.call(rollback(initial.versions[0].id), {}, 409)
  await admin.call(rollback(published.backupId!), {})
  await reopenWorkspace()
  const restored = await live()
  assert.equal(restored.release?.requests[0].status, 'rolledBack')
  assert.equal(restored.release?.requests[0].rolledBackBy, 'admin')
  assert.ok(restored.release?.requests[0].rolledBackAt)
  assert.deepEqual(restored.policy, initial.policy)
  assert.equal(restored.agents.find((a) => a.id === agent.id)?.description, agent.description)
  assert.deepEqual(restored.versions[0].policy, candidate)
  assert.equal(restored.versions.length, after.versions.length + 1)
  assert.deepEqual(restored.tasks, initial.tasks)
  assert.deepEqual(restored.orders, initial.orders)
  await admin.call(rollback(published.backupId!), {}, 409)
  await admin.call(rollback(restored.versions[0].id), {}, 409)
  await operator.call(path + 'verify', { id }, 409)
})

test('管理员也不得自审，驳回或撤销后不得签批和发布，非发起运营无撤销权', async (t) => {
  const { admin, operator, account, initial, live, compare, configure, submit } = await workspace(t)
  const other = await account('operator', 'other')
  const { version } = await configure()
  const self = await submit((await compare()).id, version, admin)
  await admin.call(path + 'approve', { id: self.id, note: '自审' }, 403)
  assert.equal((await admin.call(path + 'cancel', { id: self.id })).status, 'cancelled')
  const pending = await submit((await compare()).id, version)
  await other.call(path + 'cancel', { id: pending.id }, 403)
  await other.call(path + 'reject', { id: pending.id, note: '非管理员' }, 403)
  const rejected = await admin.call(path + 'reject', { id: pending.id, note: '需要补充样本' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.reviewNote, '需要补充样本')
  assert.equal(rejected.reviewedBy, 'admin')
  const fresh = await submit((await compare()).id, version)
  assert.equal((await operator.call(path + 'cancel', { id: fresh.id })).status, 'cancelled')
  for (const { id } of [self, pending, fresh]) {
    if (id !== self.id) await admin.call(path + 'approve', { id, note: '不得重开' }, 409)
    await operator.call(path + 'publish', { id }, 409)
  }
  const after = await live()
  assert.deepEqual(after.policy, initial.policy)
  assert.deepEqual(after.versions, initial.versions)
})

test('报告退出最近 20 份后仍能查看，但已有审批不能用来发布归档报告', async (t) => {
  const { admin, operator, compare, configure, submit, live, initial } = await workspace(t)
  const { version } = await configure()
  const archived = await compare()
  const { id } = await submit(archived.id, version)
  await admin.call(path + 'approve', { id, note: '确认' })
  for (let i = 0; i < 20; i++) await compare()
  assert.deepEqual(await admin.call('/quality/reports/' + archived.id), archived)
  assert.ok(!(await live()).policyReports?.some((r) => r.id === archived.id))
  await operator.call(path + 'check', { reportId: archived.id }, 409)
  await operator.call(path + 'publish', { id }, 409)
  assert.deepEqual((await live()).versions, initial.versions)
})

test('审批不能冻结评测条件，门禁版本、样本或报告年龄变化后发布须重新校验', async (t) => {
  const { admin, operator, initial, live, compare, configure, submit, checks } = await workspace(t)
  const first = await configure({ maxAgeHours: 1 })
  const approve = async (version: number) => {
    const report = await compare()
    const pending = await submit(report.id, version)
    await admin.call(path + 'approve', { id: pending.id, note: '确认' })
    return pending
  }
  const prior = await approve(first.version)
  const latest = await configure({ minSamples: 2 })
  await operator.call(path + 'publish', { id: prior.id }, 409)
  const changed = await approve(latest.version)
  const waiting = await submit((await compare()).id, latest.version)
  await admin.call('/evaluations', {
    id: randomUUID(),
    agentId: 'mia',
    text: '请转人工',
    expected: 'human.transfer',
  })
  assert.equal((await checks(changed.reportId)).fresh.passed, false)
  await admin.call(path + 'approve', { id: waiting.id, note: '样本已变化' }, 409)
  await operator.call(path + 'publish', { id: changed.id }, 409)
  const old = await approve(latest.version)
  const future = Date.now() + 3601000
  t.mock.method(Date, 'now', () => future)
  assert.equal((await checks(old.reportId)).age.passed, false)
  await admin.call(path + 'publish', { id: old.id }, 409)
  const after = await live()
  assert.deepEqual(after.versions, initial.versions)
  assert.deepEqual(after.policy, initial.policy)
  assert.ok(!after.policyReports?.some((r) => r.appliedAt))
})

test('只有最后生效版本可回滚，复验使用最新样本，失败后仍可恢复至上一个安全策略', async (t) => {
  const { operator, admin, configure, submit, compare, publish, candidate, live, reopenWorkspace } =
    await workspace(t)
  const { version } = await configure({ requireApproval: false })
  const first = await publish((await submit((await compare()).id, version)).id)
  const changed = { ...candidate, retries: candidate.retries + 1 }
  const next = await publish((await submit((await compare(changed)).id, version)).id)
  const current = await live()
  await admin.call(rollback(first.backupId!), {}, 409)
  assert.deepEqual((await live()).policy, changed)
  await admin.call('/evaluations', {
    id: randomUUID(),
    agentId: 'mia',
    text: '转人工',
    expected: 'order.query',
  })
  const failed = await operator.call(path + 'verify', { id: next.id })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.verifiedTotal, current.evaluations.length + 1)
  assert.equal(failed.verifiedPassed, current.evaluations.length)
  await reopenWorkspace()
  assert.deepEqual((await live()).release?.requests[0], failed)
  await admin.call(rollback(next.backupId!), {})
  assert.deepEqual((await live()).policy, candidate)
  await admin.call(rollback(first.backupId!), {}, 409)
  assert.deepEqual((await live()).policy, candidate)
})

test('坐席和客户无门禁数据及操作权，租户间报告与申请不串用', async (t) => {
  const { admin, guest, account, browser, live, compare, configure, submit } = await workspace(t)
  const config = await configure()
  const report = await compare()
  const pending = await submit(report.id, config.version)
  const { id, reportId } = pending
  const agent = await account('agent')
  for (const actor of [agent, guest]) {
    assert.equal((await actor.call('/state')).release, undefined)
    for (const [action, data] of [
      ['config', config],
      ['check', { reportId }],
      ['submit', { reportId, note: '越权', version: config.version }],
      ['approve', { id, note: '越权' }],
      ['reject', { id, note: '越权' }],
      ['publish', { id }],
      ['cancel', { id }],
      ['verify', { id }],
    ] as const)
      await actor.call(path + action, data, 403)
  }
  const slug = 'other-tenant'
  const password = credential()
  await admin.call('/tenants', { slug, name: '隔离租户', password }, 201)
  const other = browser(false, slug)
  await other.call('/auth/login', { name: 'admin', password })
  const before: State = await other.call('/state')
  assert.ok(!before.release?.config.enabled)
  assert.ok(!before.release?.requests.length)
  await other.call(path + 'config', { ...defaultReleaseConfig, enabled: true })
  await other.call(path + 'check', { reportId }, 409)
  await other.call(path + 'submit', { reportId, note: '外部报告', version: config.version }, 409)
  await other.call(path + 'approve', { id, note: '跨租户审批' }, 409)
  await other.call(path + 'publish', { id }, 409)
  assert.deepEqual((await other.call('/state')).release.requests, [])
  assert.deepEqual((await live()).release?.requests, [pending])
})

test('上一版自身有故障时允许发布修复，但不能回滚引入原故障，数据库不增加伪备份', async (t) => {
  const { admin, operator, initial, live, compare, configure, submit, publish, reopenWorkspace } =
    await workspace(t)
  const broken = { ...initial.policy, minConfidence: 1 }
  await admin.call('/policy', broken)
  const { version } = await configure({ requireApproval: false, minImproved: 1 })
  const report = await compare()
  assert.ok(report.improved > 0)
  const release = await publish((await submit(report.id, version)).id)
  const before = await live()
  assert.deepEqual(before.versions[0].policy, broken)
  const error = await operator.call(rollback(release.backupId!), {}, 400)
  assert.match(error.error, /回滚/)
  await reopenWorkspace()
  const after = await live()
  assert.deepEqual(after.policy, before.policy)
  assert.deepEqual(after.evaluations, before.evaluations)
  assert.deepEqual(after.versions, before.versions)
  assert.deepEqual(after.release, before.release)
})

test('两条上线审计中任一写入失败，审批、策略、报告和备份原子回退，同一申请可重试', async (t) => {
  const { admin, dir, live, compare, configure, submit, reopenWorkspace } = await workspace(t)
  const { version } = await configure()
  const report = await compare()
  const { id } = await submit(report.id, version)
  const approved = await admin.call(path + 'approve', { id, note: '同意上线' })
  const before = await live()
  const snapshot = async () => {
    const state = await live()
    assert.deepEqual(state.release?.requests, [approved])
    assert.deepEqual(state.policy, before.policy)
    assert.deepEqual(state.versions, before.versions)
    assert.deepEqual(state.policyReports, before.policyReports)
    assert.deepEqual(state.events, before.events)
    assert.deepEqual(await admin.call('/quality/reports/' + report.id), report)
  }
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const entries = ['config.release.published', 'config.policy.applied']
  try {
    for (const type of entries) {
      db.exec(`CREATE TRIGGER fail_release BEFORE INSERT ON events
        WHEN json_extract(NEW.body, '$.type') = '${type}'
        BEGIN SELECT RAISE(ABORT, 'test_rejected'); END`)
      try {
        const error = await admin.call(path + 'publish', { id }, 400)
        assert.match(error.error, /test_rejected/)
        await snapshot()
      } finally {
        db.exec('DROP TRIGGER fail_release')
      }
    }
  } finally {
    db.close()
  }
  await reopenWorkspace()
  await snapshot()
  const applied = await admin.call(path + 'publish', { id })
  assert.equal(applied.status, 'published')
  assert.equal(applied.id, id)
  const after = await live()
  assert.equal(after.versions.length, before.versions.length + 1)
  assert.deepEqual(after.policy, report.candidate)
  assert.equal((await admin.call('/quality/reports/' + report.id)).appliedAt, applied.publishedAt)
  for (const type of entries) assert.equal(after.events.filter((e) => e.type === type).length, 1)
})

test('启用上线门禁时快照不可排除未转正式用例的已标注 Badcase', async (t) => {
  const { admin, operator, configure, live } = await workspace(t)
  const issue = await operator.call(
    '/badcases',
    {
      agentId: 'mia',
      text: '找人工',
      expected: 'order.refund',
      cause: 'intent',
      status: 'open',
      owner: '',
      notes: '',
      outcome: '',
    },
    201,
  )
  await operator.call('/versions', { note: '开启前备份', checkBadCases: false })
  await configure()
  const before = await live()
  for (const actor of [admin, operator]) {
    const blocked = await actor.call('/versions', { note: '仅正式用例', checkBadCases: false }, 409)
    assert.equal(blocked.badCaseId, issue.id)
  }
  assert.deepEqual((await live()).versions, before.versions)
})

test('确认与实际回滚范围必须一致，门禁切换后旧确认不得覆盖业务或打断控制', async (t) => {
  const { admin, operator, initial, live, configure, submit, compare, publish } = await workspace(t)
  const { version } = await configure({ requireApproval: false })
  const published = await publish((await submit((await compare()).id, version)).id)
  const route = rollback(published.backupId!)
  const agent = { ...initial.agents[0], description: '上线后继续编辑的业务配置' }
  await operator.call('/agents', agent)
  const interruption = await admin.call('/interruption', {
    ...initial.interruption,
    adaptive: !initial.interruption.adaptive,
  })
  for (const enabled of [false, true]) {
    await configure({ enabled })
    const before = await live()
    const stale = await operator.call(route, { expectedScope: enabled ? 'workspace' : 'policy' }, 409)
    assert.match(stale.error, /重新核对回滚范围/)
    await admin.call(route, { expectedScope: 'invalid' }, 400)
    const after = await live()
    assert.deepEqual(after.agents, before.agents)
    assert.deepEqual(after.interruption, before.interruption)
    assert.deepEqual(after.policy, before.policy)
    assert.deepEqual(after.release, before.release)
    assert.deepEqual(after.versions, before.versions)
  }
  await operator.call(route, { expectedScope: 'policy' })
  const restored = await live()
  assert.deepEqual(restored.policy, initial.policy)
  assert.equal(restored.agents.find((a) => a.id === agent.id)?.description, agent.description)
  assert.deepEqual(restored.interruption, interruption)
  await configure({ enabled: false })
  await admin.call(route, { expectedScope: 'workspace' })
  const full = await live()
  assert.deepEqual(full.agents, initial.agents)
  assert.deepEqual(full.interruption, initial.interruption)
})
