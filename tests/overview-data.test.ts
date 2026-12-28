import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, Session, Task } from '../shared.ts'
import { dashboardDefaults, dashboardFields } from '../dashboard.ts'
import { matchesSource } from '../web/adminData.ts'
import { activity, chartScale, ranges, trendCsv, workQueues } from '../web/overviewData.ts'

const message = (createdAt: number, role: Message['role'] = 'user'): Message => ({
  id: role + createdAt,
  role,
  text: '页面外不可见的文字',
  createdAt,
})
const session = (id: string, createdAt: number, messages: Message[] = []): Session => ({
  id,
  agentId: 'agent',
  name: id,
  channel: 'chat',
  status: 'human',
  createdAt,
  updatedAt: createdAt,
  messages,
  intents: [],
})
const task = (id: string, status: string, createdAt: number, updatedAt = createdAt): Task => ({
  id,
  sessionId: 'a',
  intentId: 'ticket',
  capabilityId: 'logistics',
  status,
  createdAt,
  updatedAt,
  attempts: 0,
  input: {},
})
test('滚动窗口按消息与会话各自的时间统计，边界只记一次，继承的原话不重复计入', () => {
  const start = 600000,
    next = start + 300000,
    end = start + ranges.hour
  const rows = [
    session('before', start - 1, [
      message(start - 1),
      message(start),
      message(next - 1),
      message(next),
      message(next + 1, 'operator'),
    ]),
    session('first', start, [
      message(next, 'assistant'),
      message(next + 2, 'system'),
      { ...message(next + 3), inherited: true },
    ]),
    session('last', end, [message(end), message(end + 1)]),
  ]
  const { bins, totals } = activity(rows, start, 'hour')
  assert.equal(bins.length, 12)
  assert.deepEqual(bins[0], { start, end: next, created: 1, messages: 2 })
  assert.equal(bins[1].messages, 1)
  assert.deepEqual(bins.at(-1), { start: end - 300000, end, created: 1, messages: 1 })
  assert.deepEqual(totals, { created: 2, messages: 4 })
  assert.equal(activity(rows, start, 'day').bins.length, 12)
  assert.equal(activity(rows, start, 'week').bins.length, 7)
  assert.equal(activity(rows, start, 'month').bins.length, 15)
})
test('选中时间格或指标只改变下钻会话，按渠道对比时仍保留完整分布', () => {
  const first = session('new', 0)
  const repeat = session('repeat', -100, [message(1), message(2)])
  const phone = session('phone', 0, [message(3)])
  phone.channel = 'phone'
  const rows = [first, repeat, phone]
  const chart = activity(rows, 0, 'hour', { channel: 'chat', slot: 0 })
  assert.deepEqual(chart.visible, [first, repeat])
  assert.deepEqual(chart.totals, { created: 1, messages: 2 })
  assert.deepEqual(chart.channels, [
    ['chat', 2],
    ['phone', 1],
  ])
  assert.deepEqual(activity(rows, 0, 'hour', { slot: 0, series: 'messages' }).visible, [repeat, phone])
  assert.deepEqual(activity(rows, 0, 'hour', { slot: 0, series: 'created' }).visible, [first, phone])
  assert.deepEqual(activity(rows, 0, 'hour', { slot: 3 }).visible, [])
  const csv = trendCsv(chart.bins)
  assert.equal(csv.trim().split('\r\n').length, 13)
  assert.equal(csv.split('\r\n')[1], '1970-01-01T00:00:00.000Z,1970-01-01T00:05:00.000Z,1,2')
  assert.doesNotMatch(csv, /new,|repeat|不可见/)
})
test('整数坐标轴覆盖峰值并约束网格行数，重复取样不受显示尺寸影响', () => {
  for (const peak of [0, 1, 2, 3, 4, 5, 9, 12, 26, 99, 100, 1001, 730283, 1e8]) {
    const { ceiling, step } = chartScale(peak)
    assert.ok(ceiling >= peak && Number.isInteger(step) && step >= 1)
    assert.equal(ceiling % step, 0)
    assert.ok(ceiling / step <= 4)
  }
})
test('示例、沙盒与生产筛选兼容脱敏后的会话，角色默认值均来自可见指标', () => {
  const base = session('s', 0)
  assert.ok(matchesSource(base, 'production'))
  for (const row of [
    { ...base, sandbox: true },
    { ...base, simulation: { delayMs: 0, fail: false, sandbox: { tools: {} } } },
  ]) {
    assert.ok(matchesSource(row, 'sandbox'))
    assert.ok(!matchesSource(row, 'production'))
  }
  assert.ok(!matchesSource({ ...base, demo: true }, 'production'))
  assert.ok(matchesSource({ ...base, demo: true }, 'demo'))
  for (const role of ['admin', 'operator', 'agent']) {
    const defaults = dashboardDefaults(role)
    assert.ok(defaults.metrics.every((k) => dashboardFields(role).includes(k)))
    assert.equal(new Set(defaults.metrics).size, defaults.metrics.length)
    assert.equal(defaults.metrics.length, role === 'agent' ? 0 : 6)
  }
  assert.ok(!dashboardFields('operator').includes('budget'))
})
test('待回复从最后一组客户消息开始计算，审批按发起时间，异常按更新时间', () => {
  const a = session('a', 0, [message(1, 'operator'), message(4), message(6), message(8, 'assistant')])
  const b = session('b', 0, [message(1), message(2, 'assistant'), message(3)])
  const answered = session('done', 0, [message(10), message(20, 'operator')])
  const inherited = session('fork', 0, [{ ...message(4), inherited: true }])
  const queues = workQueues(
    [a, b, answered, inherited],
    [
      task('older', 'completed', 1),
      task('pending', 'waiting_approval', 7),
      task('oldest', 'waiting_approval', 2, 9),
      task('completed', 'completed', 3),
      task('bad', 'failed', 4, 8),
      task('latest', 'uncertain', 3, 11),
      { ...task('other', 'completed', 7), sessionId: 'not-visible' },
    ],
    3,
  )
  assert.deepEqual(queues.waiting, [
    { session: b, since: 3 },
    { session: a, since: 4 },
  ])
  assert.equal(queues.handed, 4)
  assert.equal(queues.total, 5)
  assert.equal(queues.completed, 1)
  assert.deepEqual(
    queues.approval.map((t) => t.id),
    ['oldest', 'pending'],
  )
  assert.deepEqual(
    queues.issues.map((t) => t.id),
    ['latest', 'bad'],
  )
})
