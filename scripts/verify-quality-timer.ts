import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from '../tests/httpFixture.ts'
import { setTimeout as wait } from 'node:timers/promises'
test('scheduled review fires once after reopening the workspace', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查昨天的订单' })
  const base = '/quality/automation'
  const original = await admin.call(base)
  const before = await admin.call('/state')
  const config = {
    ...original.config,
    enabled: true,
    retest: true,
    intervalMinutes: 1,
    rules: ['lowConfidence'],
    confidence: 100,
    autoCollect: true,
  }
  const start = Date.now()
  const saved = await admin.call(base, { config, revision: 0 })
  const dry = await admin.call(base + '/preview', { config })
  assert.equal(dry.matched, 1)
  await wait(1200)
  await reopenWorkspace()
  assert.equal((await admin.call(base)).nextAt, saved.nextAt)
  const deadline = Date.now() + 70000
  while (Date.now() < deadline) {
    const curr = await admin.call(base)
    const run = curr.runs[0]
    if (!run) {
      await wait(900)
      continue
    }
    assert.equal(run.source, 'scheduled')
    assert.equal(run.collected, 1)
    assert.equal(curr.runs.length, 1)
    assert.ok(run.at >= saved.nextAt)
    const report = await admin.call('/quality/reports/' + run.reportId)
    assert.equal(report.source, 'scheduled')
    const state = await admin.call('/state')
    assert.deepEqual(state.tasks, before.tasks)
    assert.equal(state.badCases[0].expected, '')
    assert.deepEqual(state.policy, before.policy)
    console.log({
      msToFire: run.at - start,
      lateMs: run.at - saved.nextAt,
      sampled: run.sampled,
      matched: run.matched,
      collected: run.collected,
      experimentSize: report.total,
      excluded: report.excluded,
    })
    const off = await admin.call(base, { config: { ...config, enabled: false }, revision: saved.revision })
    assert.equal(off.nextAt, undefined)
    return
  }
  assert.fail('timeout')
})
