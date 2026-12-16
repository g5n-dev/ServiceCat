import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import type { Comparison } from '../quality.ts'
import type { State } from '../shared.ts'
import { defaultReleaseConfig } from '../release.ts'

const compare = '/quality/compare'
const reports = '/quality/reports'
const arms = (report: Comparison) => new Map(report.rows.map((row) => [row.id, row.arm]))

test('离线分组与整批对比共用原始样本、指标和门禁，重启后从原报告读取，不改变线上状态', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  await admin.call('/quality/release/config', { ...defaultReleaseConfig, enabled: true })
  const before: State = await admin.call('/state')
  const policy = { ...before.policy, approval: 'all' }
  const full: Comparison = await operator.call(compare, { policy })
  const report: Comparison = await operator.call(compare, { policy, abPercent: 25, parentId: full.id })
  assert.ok(!('ab' in full) && full.rows.every((r) => !('arm' in r)))
  assert.deepEqual(report.ab, { percent: 25, unitsA: 4, unitsB: 2, algorithm: 'group-v1' })
  assert.equal(report.rows.filter((r) => r.arm === 'B').length, 2)
  assert.equal(report.rows.filter((r) => r.arm === 'A').length, 4)
  assert.deepEqual(
    report.rows.map(({ arm: _, ...row }) => row),
    full.rows,
  )
  for (const key of [
    'sampleVersion',
    'checks',
    'live',
    'next',
    'total',
    'improved',
    'regressed',
    'changed',
  ] as const)
    assert.deepEqual(report[key], full[key])
  const { checks } = await operator.call('/quality/release/check', { reportId: report.id })
  assert.ok(checks.find((c: { key: string }) => c.key === 'fresh').passed)
  const after: State = await admin.call('/state')
  for (const key of ['versions', 'policy', 'release', 'sessions', 'tasks', 'orders', 'evaluations'] as const)
    assert.deepEqual(after[key], before[key])
  const summary = after.policyReports![0]
  assert.deepEqual(summary.ab, report.ab)
  assert.ok(!('rows' in summary))
  await admin.call('/evaluations', { ...before.evaluations[0], text: '修改原样本' })
  await reopenWorkspace()
  assert.deepEqual(await operator.call(reports + '/' + full.id), full)
  assert.deepEqual(await operator.call(reports + '/' + report.id), report)
  const next: Comparison = await operator.call(compare, { policy, parentId: report.id })
  assert.ok(!('ab' in next) && !next.rows.some((r) => 'arm' in r))
})

test('同会话的多轮和已提升的 Badcase 不拆分；没有第二个独立单元不允许分组', async (t) => {
  const { admin, guest, store } = await environment(t)
  const policy = { ...store.state.policy, approval: 'all' }
  store.state.evaluations = []
  const add = async (sessionId: string, text: string) => {
    await guest.call('/sessions/' + sessionId + '/messages', { text })
    const turn = store.getSession(sessionId)!.messages.findLast((m) => m.role === 'user')!
    return admin.call(
      '/badcases',
      {
        sessionId,
        messageId: turn.id,
        expected: 'unknown',
        cause: 'intent',
        status: 'open',
        outcome: '',
        owner: '',
        notes: '',
      },
      201,
    )
  }
  const first = (await guest.call('/sessions', {}, 201)).id
  const issue = await add(first, '你好')
  await admin.call('/badcases/' + issue.id + '/promote', { updatedAt: issue.updatedAt })
  await add(first, '谢谢')
  const insufficient = await admin.call(compare, { policy, abPercent: 50 }, 400)
  assert.match(insufficient.error, /两个独立样本单元/)
  const second = (await guest.call('/sessions', {}, 201)).id
  await add(second, '你好')
  for (const abPercent of [10, 90]) {
    const result: Comparison = await admin.call(compare, { policy, abPercent })
    assert.deepEqual(result.ab, { percent: abPercent, unitsA: 1, unitsB: 1, algorithm: 'group-v1' })
    assert.equal(result.total, 3)
    const same = result.rows.filter((r) => r.sessionId === first)
    assert.equal(same.length, 2)
    assert.equal(same[0].arm, same[1].arm)
    assert.notEqual(same[0].arm, result.rows.find((r) => r.sessionId === second)!.arm)
  }
})

test('无会话按智能体和规范化原话合并，样本顺序、预期答案与候选结果不影响分组', async (t) => {
  const { admin, store } = await environment(t)
  const { state } = store
  const policy = { ...state.policy, approval: 'all' }
  state.agents.push({ ...state.agents[0], id: 'mia2' })
  const sample = { id: 'base', agentId: 'mia', text: '  ＨＥＬＬＯ    Kitty ', expected: 'unknown' }
  state.evaluations = [sample, { ...sample, id: 'duplicate', text: 'hello kitty' }]
  await admin.call(compare, { policy, abPercent: 50 }, 400)
  state.evaluations.push({ ...sample, id: 'other', agentId: 'mia2' })
  const paired: Comparison = await admin.call(compare, { policy, abPercent: 50 })
  assert.equal(arms(paired).get('base'), arms(paired).get('duplicate'))
  assert.notEqual(arms(paired).get('base'), arms(paired).get('other'))
  for (let i = 0; i < 10; i++)
    state.evaluations.push({ ...sample, id: 'row' + i, text: '查订单 SC' + (20260510 + i) })
  const first: Comparison = await admin.call(compare, { policy, abPercent: 50 })
  state.evaluations.reverse()
  const reordered: Comparison = await admin.call(compare, { policy, abPercent: 50 })
  assert.equal(reordered.sampleVersion, first.sampleVersion)
  assert.deepEqual(arms(reordered), arms(first))
  for (const row of state.evaluations) row.expected = 'order.query'
  const relabeled: Comparison = await admin.call(compare, {
    policy: { ...state.policy, minConfidence: 1 },
    abPercent: 50,
  })
  assert.notEqual(relabeled.sampleVersion, first.sampleVersion)
  assert.notDeepEqual(relabeled.next, first.next)
  assert.deepEqual(arms(relabeled), arms(first))
})

test('拒绝非法比例、伪造分组、相同策略与空样本，不生成报告；未传比例时保留旧行为', async (t) => {
  const { admin, store } = await environment(t)
  const live = store.state.policy
  const policy = { ...live, approval: 'all' }
  for (const abPercent of [9, 91, 49.5, '50', null, false])
    await admin.call(compare, { policy, abPercent }, 400)
  await admin.call(compare, { policy, abPercent: 50, ab: { unitsB: 5 } }, 400)
  for (const candidate of [live, { ...live, agentId: '' }]) {
    const failure = await admin.call(compare, { policy: candidate, abPercent: 50 }, 400)
    assert.match(failure.error, /候选策略与线上策略相同/)
  }
  store.state.evaluations = []
  await admin.call(compare, { policy, abPercent: 50 }, 400)
  assert.deepEqual(await admin.call(reports), { reports: [] })
  const legacy: Comparison = await admin.call(compare, { policy: live })
  assert.equal(legacy.total, 0)
  assert.ok(!('ab' in legacy))
})
