import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { environment } from './httpFixture.ts'
import { maxVersions } from '../workspaceVersions.ts'
import type { State } from '../shared.ts'

test('工作区按生效配置留痕，草稿、读操作不产版本，历史不复制凭据或提示词', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const staff = await env.account('agent')
  const state = (): Promise<State> => admin.call('/state')
  const initial = await state()
  const saved = await admin.call('/versions', { note: '周一验收', expectedVersion: 0 })
  const first = (await state()).workspaceHistory![0]
  assert.equal(first.seq, 1)
  assert.equal(first.snapshotId, saved.id)
  assert.equal(first.kind, 'checkpoint')
  assert.deepEqual(first.changed, [])
  const card = initial.cards[0]
  const draft = await admin.call('/cards', {
    id: card.id,
    draft: { ...card.draft, name: '临时模板' },
    updatedAt: card.updatedAt,
  })
  assert.deepEqual((await state()).workspaceHistory, [first])
  await admin.call('/cards/' + encodeURIComponent(card.id) + '/publish', { updatedAt: draft.updatedAt })
  const published = (await state()).workspaceHistory![0]
  assert.equal(published.seq, 2)
  assert.deepEqual(published.changed, ['cards'])
  const agent = { ...initial.agents[0], prompt: '内部测试文本不进清单' }
  await admin.call('/agents', agent)
  const updated = await state()
  assert.deepEqual(updated.workspaceHistory![0].changed, ['prompts'])
  assert.doesNotMatch(JSON.stringify(updated.workspaceHistory), /内部测试文本|临时模板/)
  assert.equal((await staff.call('/state')).workspaceHistory, undefined)
  assert.equal((await guest.call('/state')).workspaceHistory, undefined)
  await admin.call(
    '/versions/' + saved.id + '/rollback',
    { expectedScope: 'workspace', expectedVersion: 2 },
    409,
  )
  await admin.call('/versions', { note: '错误基线', expectedVersion: 2 }, 409)
  assert.deepEqual((await state()).workspaceHistory, updated.workspaceHistory)
  await admin.call('/versions/' + saved.id + '/rollback', { expectedScope: 'workspace', expectedVersion: 3 })
  const rolled = await state()
  const history = rolled.workspaceHistory!
  assert.deepEqual(
    history.map((v) => v.seq),
    [4, 3, 2, 1],
  )
  assert.equal(history[0].kind, 'rollback')
  assert.equal(history[0].snapshotId, saved.id)
  assert.equal(history[0].backupId, rolled.versions[0].id)
  assert.equal(history[0].manifest.prompts, first.manifest.prompts)
  assert.equal(history[0].manifest.cards, published.manifest.cards)
  await env.reopenWorkspace()
  assert.deepEqual((await state()).workspaceHistory, history)
})
test('实验应用与版本审计一起提交，拒写无版本漂移，报告反向关联快照和已发布版本', async (t) => {
  const { admin, store, dir } = await environment(t)
  const initial = store.state
  const report = await admin.call('/quality/compare', {
    name: '确认审批',
    abPercent: 50,
    policy: { ...initial.policy, approval: 'all' },
  })
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER deny BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.policy.applied' BEGIN SELECT RAISE(ABORT,'test_denied'); END",
    )
    await admin.call('/quality/apply', { id: report.id }, 400)
    assert.equal(initial.workspaceHistory, undefined)
    assert.equal(initial.policyRevision, undefined)
    db.exec('DROP TRIGGER deny')
  } finally {
    db.close()
  }
  await admin.call('/quality/apply', { id: report.id })
  const current = initial.workspaceHistory![0]
  assert.equal(current.reportId, report.id)
  assert.equal(current.kind, 'experiment')
  assert.equal(current.ab, true)
  assert.equal(current.policyRevision, 1)
  assert.deepEqual(current.changed, ['policy'])
  assert.equal(current.backupId, initial.versions[0].id)
  assert.equal(current.note, '确认审批')
})
test('工作区版本上限与单调序号独立，重复提交相同策略不会提升修订号', async (t) => {
  const { admin, store } = await environment(t)
  const live = store.state
  await admin.call('/policy', live.policy)
  const original = live.policyRevision ?? 0
  for (let i = 0; i < maxVersions + 2; i++) {
    await admin.call('/interruption', { ...live.interruption, threshold: i % 2 ? 0.031 : 0.038 })
  }
  const seq = live.workspaceHistory!.map((v) => v.seq)
  assert.equal(seq.length, maxVersions)
  assert.equal(seq.at(0), maxVersions + 2)
  assert.equal(seq.at(-1), 3)
  assert.equal(live.policyRevision ?? 0, original)
})
