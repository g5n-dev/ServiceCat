import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { State, Policy } from '../shared.ts'
import type { Comparison } from '../quality.ts'
import {
  defaultReleaseConfig,
  type ReleaseCheck,
  type ReleaseRequest,
  type ReleaseConfig,
} from '../release.ts'
import { environment } from './httpFixture.ts'

const gate = '/quality/release/'
const restore = (id: string) => '/versions/' + id + '/rollback'
async function setup(t: TestContext) {
  const env = await environment(t)
  const { admin } = env
  const operator = await env.account('operator')
  const live = (): Promise<State> => admin.call('/state')
  const initial = await live()
  const candidate: Policy = { ...initial.policy, approval: 'all' }
  async function enable(enabled = true, requireApproval = false): Promise<ReleaseConfig> {
    const config = (await live()).release?.config ?? defaultReleaseConfig
    return admin.call(gate + 'config', { ...config, enabled, requireApproval })
  }
  const compare = (policy = candidate, abPercent?: number): Promise<Comparison> =>
    operator.call('/quality/compare', { policy, abPercent })
  async function check(reportId: string, key: ReleaseCheck['key']) {
    const { checks }: { checks: ReleaseCheck[] } = await operator.call(gate + 'check', { reportId })
    return checks.find((c) => c.key === key)
  }
  const submit = (reportId: string, version: number): Promise<ReleaseRequest> =>
    operator.call(gate + 'submit', { reportId, version })
  const publish = (id: string): Promise<ReleaseRequest> => operator.call(gate + 'publish', { id })
  return {
    admin,
    operator,
    live,
    initial,
    candidate,
    enable,
    compare,
    check,
    submit,
    publish,
    reopen: env.reopenWorkspace,
    dir: env.dir,
    state: env.store.state,
  }
}

test('同基线两份已批准申请，第一份发布再回滚后旧分组报告和第二份批准均不可重用', async (t) => {
  const { admin, operator, initial, live, enable, compare, check, submit, publish, reopen } = await setup(t)
  const { version } = await enable(true, true)
  const one = await compare()
  const two = await compare({ ...initial.policy, allowPredict: false }, 50)
  assert.equal(two.baselineRevision, 0)
  assert.equal(two.scopeSamples, two.total)
  assert.equal(two.workspaceVersion, 0)
  const first = await submit(one.id, version)
  const other = await submit(two.id, version)
  for (const { id } of [first, other]) await admin.call(gate + 'approve', { id })
  const active = await publish(first.id)
  assert.equal(active.publishedRevision, 1)
  assert.equal((await live()).policyRevision, 1)
  await operator.call(restore(active.backupId!), { expectedScope: 'policy' })
  await reopen()
  const restored = await live()
  assert.equal(restored.policyRevision, 2)
  assert.deepEqual(restored.policy, initial.policy)
  assert.equal((await check(two.id, 'fresh'))?.passed, false)
  await operator.call(gate + 'publish', { id: other.id }, 409)
  assert.deepEqual((await live()).versions, restored.versions)
  assert.equal((await admin.call('/quality/reports/' + two.id)).appliedAt, undefined)
  const renewed = await compare(two.candidate, 50)
  assert.equal(renewed.baselineRevision, 2)
  assert.equal(renewed.workspaceVersion, restored.workspaceHistory![0].seq)
  await operator.call('/versions', { note: '只新增快照，不改变策略' })
  assert.notEqual((await live()).workspaceHistory![0].seq, renewed.workspaceVersion)
  assert.equal((await check(renewed.id, 'fresh'))?.passed, true)
  const request = await submit(renewed.id, version)
  await admin.call(gate + 'approve', { id: request.id })
  assert.equal((await publish(request.id)).publishedRevision, 3)
})

test('关门禁后改动再保存相同策略，重新启用时旧发布不再允许复验和回滚', async (t) => {
  const { operator, initial, live, candidate, compare, enable, submit, publish, reopen } = await setup(t)
  const { version } = await enable()
  const active = await publish((await submit((await compare()).id, version)).id)
  await enable(false)
  await operator.call('/policy', candidate)
  assert.equal((await live()).policyRevision, active.publishedRevision)
  assert.equal((await operator.call(gate + 'verify', { id: active.id })).status, 'verified')
  await operator.call('/policy', initial.policy)
  await operator.call('/policy', candidate)
  await enable()
  await reopen()
  const current = await live()
  assert.deepEqual(current.policy, candidate)
  assert.equal(current.policyRevision, 3)
  await operator.call(gate + 'verify', { id: active.id }, 409)
  await operator.call(restore(active.backupId!), { expectedScope: 'policy' }, 409)
  const unchanged = await live()
  assert.deepEqual(unchanged.release, current.release)
  assert.deepEqual(unchanged.versions, current.versions)
  assert.equal(unchanged.policyRevision, current.policyRevision)
})

test('没有目标智能体样本时全量再高也不可直接应用或提审，补目标样本后仍需全量回归', async (t) => {
  const { operator, initial, live, candidate, compare, check, enable, submit, publish } = await setup(t)
  const agent = { ...initial.agents[0], id: 'target', name: '仅本组' }
  await operator.call('/agents', agent)
  const scoped = { ...candidate, agentId: agent.id }
  const full = await compare(scoped)
  const ab = await compare(scoped, 50)
  for (const r of [full, ab]) {
    assert.equal(r.scopeSamples, 0)
    assert.equal(r.next.passed, initial.evaluations.length)
    const body = await operator.call('/quality/apply', { id: r.id }, 409)
    assert.match(body.error, /智能体没有已标注样本/)
  }
  const { version } = await enable()
  for (const r of [full, ab]) {
    assert.deepEqual(await check(r.id, 'scope'), { key: 'scope', actual: 0, limit: 1, passed: false })
    await operator.call(gate + 'submit', { reportId: r.id, version }, 409)
  }
  assert.deepEqual((await live()).policy, initial.policy)
  await operator.call('/evaluations', { ...initial.evaluations[0], agentId: agent.id, id: 'target-case' })
  const existing = initial.evaluations[0]
  await operator.call('/evaluations', { ...existing, expected: 'unknown' })
  const regression = await compare(scoped, 50)
  assert.equal(regression.scopeSamples, 1)
  assert.equal((await check(regression.id, 'scope'))?.passed, true)
  assert.equal((await check(regression.id, 'regression'))?.passed, false)
  await operator.call(gate + 'submit', { reportId: regression.id, version }, 409)
  await operator.call('/evaluations', existing)
  const good = await compare(scoped, 50)
  assert.equal(good.scopeSamples, 1)
  assert.equal(good.next.passed, initial.evaluations.length + 1)
  const active = await publish((await submit(good.id, version)).id)
  assert.deepEqual((await live()).policy, scoped)
  const covered = await operator.call(gate + 'verify', { id: active.id })
  assert.equal(covered.verifiedScopeSamples, 1)
  assert.equal(covered.status, 'verified')
  await operator.call('/evaluations/target-case', undefined, 200, 'DELETE')
  const missing = await operator.call(gate + 'verify', { id: active.id })
  assert.equal(missing.status, 'failed')
  assert.equal(missing.verifiedScopeSamples, 0)
  assert.equal(missing.verifiedPassed, missing.verifiedTotal)
  assert.deepEqual((await live()).release?.requests[0], missing)
})

test('旧库零版报告保留应用资格，非门禁路径改回原值也必须重评', async (t) => {
  const { admin, initial, compare, live, dir, state, reopen } = await setup(t)
  const report = await compare()
  const old = await compare({ ...initial.policy, retries: 3 })
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    for (const table of ['policy_experiments', 'experiment_summaries']) {
      db.exec(
        'UPDATE ' +
          table +
          " SET body=json_remove(body,'$.baselineRevision','$.scopeSamples','$.workspaceVersion')",
      )
    }
    delete state.policyRevision
    delete state.workspaceHistory
    for (const summary of state.policyReports!) {
      delete summary.baselineRevision
      delete summary.workspaceVersion
      delete summary.scopeSamples
    }
  } finally {
    db.close()
  }
  await reopen()
  assert.equal((await admin.call('/quality/reports/' + report.id)).baselineRevision, undefined)
  await admin.call('/quality/apply', { id: report.id })
  assert.equal((await live()).policyRevision, 1)
  await admin.call('/policy', initial.policy)
  await reopen()
  await admin.call('/quality/apply', { id: old.id }, 409)
  assert.equal((await live()).policyRevision, 2)
  const renewed = await compare(old.candidate)
  await admin.call('/quality/apply', { id: renewed.id })
  assert.equal((await live()).policyRevision, 3)
})

test('迁移前已发布的旧申请仅在工作空间未换版时可复验和回滚', async (t) => {
  const { admin, initial, enable, compare, publish, submit, state, reopen, live } = await setup(t)
  const { version } = await enable()
  const active = await publish((await submit((await compare()).id, version)).id)
  // Closing the fixture persists this pre-upgrade workspace shape.
  delete state.workspaceHistory
  delete state.policyRevision
  delete state.release!.requests[0].publishedRevision
  await reopen()
  const legacy = await live()
  assert.equal(legacy.policyRevision ?? 0, 0)
  assert.equal(legacy.release?.requests[0].publishedRevision, undefined)
  assert.equal((await admin.call(gate + 'verify', { id: active.id })).status, 'verified')
  await admin.call(restore(active.backupId!), { expectedScope: 'policy' })
  const restored = await live()
  assert.deepEqual(restored.policy, initial.policy)
  assert.equal(restored.policyRevision, 1)
  await admin.call(gate + 'verify', { id: active.id }, 409)
})
