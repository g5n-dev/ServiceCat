import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from '../tests/httpFixture.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { defaultDiscovery, type DiscoveryState } from '../intentDiscovery.ts'

// No browser, mocked clocks or API polling during the scan interval.
test('重启后定时归类同一主题的三种问法，未修改规则', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const root = '/quality/discovery'
  for (const text of ['发票怎么开', '怎么开发票', '我想开个发票']) {
    const { id } = await guest.call('/sessions', {}, 201)
    await guest.call('/sessions/' + id + '/messages', { text })
  }
  const previous = await admin.call('/state')
  const saved = await admin.call(root + '/settings', {
    config: { ...defaultDiscovery, intervalMinutes: 1 },
    revision: 0,
  })
  await wait(500)
  await reopenWorkspace()
  assert.equal((await admin.call(root)).nextAt, saved.nextAt)
  await wait(saved.nextAt - Date.now() + 1500)
  const report: DiscoveryState = await admin.call(root)
  assert.equal(report.last?.source, 'scheduled')
  assert.ok(report.last.at >= saved.nextAt && report.last.at < report.nextAt!)
  assert.equal(report.last.groups.length, 1)
  const [group] = report.last.groups
  assert.equal(group.count, 3)
  assert.equal(group.sessions, 3)
  assert.equal(group.title, '开具发票')
  assert.ok(!group.keywords.includes('发票'))
  for (const word of ['发票怎么开', '开发票', '开个发票']) assert.ok(group.keywords.includes(word), word)
  const after = await admin.call('/state')
  assert.deepEqual(after.rules, previous.rules)
  assert.equal(after.events.filter((e: { type: string }) => e.type === 'config.discovery.ran').length, 1)
  console.log({
    lateMs: report.last.at - saved.nextAt,
    turns: group.count,
    sessions: group.sessions,
    title: group.title,
  })
})
