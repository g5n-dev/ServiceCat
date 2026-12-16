import assert from 'node:assert/strict'
import test from 'node:test'
import { latency } from '../scripts/bench-stats.ts'
import { correlate } from '../scripts/bench-drive.ts'

test('耗时按请求编号配对，最慢请求的阶段占比不受服务端完成顺序影响', () => {
  const rows = [
    { start: 1, sent: 3, end: 21 },
    { start: 2, sent: 3, end: 7 },
  ]
  const server = new Map([
    ['a-1', { arrival: 4, finish: 5 }],
    ['a-0', { arrival: 18, finish: 20 }],
  ])
  const stats = correlate(rows, server, 'a')
  assert.equal(stats.dispatchWait.maxMs, 15)
  assert.deepEqual(stats.slowest5Percent, {
    n: 1,
    clientSetupPercent: 10,
    dispatchWaitPercent: 75,
    fromDispatchPercent: 15,
  })
  assert.throws(() => correlate(rows, server, 'b'), /Missing paired/)
  assert.throws(() => correlate(rows.slice(1), server, 'a'), /sample count/)
  for (const sent of [0, 19, NaN]) {
    assert.throws(() => correlate([{ ...rows[0], sent }, rows[1]], server, 'a'), /clock order/)
  }
})

test('性能统计按最近秩选取分位，不改动原始时间顺序', () => {
  const rows = Array.from({ length: 100 }, (_, i) => 100 - i)
  const original = [...rows]
  assert.deepEqual(latency(rows), { n: 100, p50Ms: 50, p95Ms: 95, p99Ms: 99, maxMs: 100 })
  assert.deepEqual(rows, original)
})

test('小样本省略 P99，尾部离群值仍然出现在最大耗时中', () => {
  const rows = [...Array(19).fill(1.234), 1500]
  assert.deepEqual(latency(rows), { n: 20, p50Ms: 1.23, p95Ms: 1.23, maxMs: 1500 })
  assert.equal('p99Ms' in latency(Array(99).fill(0)), false)
})

test('拒绝空采样、负耗时与非有限数值', () => {
  for (const rows of [[], [0, -1], [NaN, 1], [Infinity]]) assert.throws(() => latency(rows), RangeError)
})
