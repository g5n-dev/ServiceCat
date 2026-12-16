import { test } from 'node:test'
import assert from 'node:assert/strict'
import { armResults, assignedOutcome } from '../abResults.ts'
import type { ComparisonRow, PolicyOutcome } from '../quality.ts'

const good: PolicyOutcome = {
  actual: 'order.query',
  status: 'done',
  passed: true,
  confidence: 1,
  approval: false,
  blocked: false,
  calls: ['query'],
  steps: [],
}
const blocked = { ...good, actual: 'unknown', status: 'blocked', passed: false, blocked: true, calls: [] }
function sample(arm: ComparisonRow['arm'], live: PolicyOutcome, candidate: PolicyOutcome): ComparisonRow {
  return {
    arm,
    live,
    candidate,
    agentId: 'mia',
    id: '1',
    change: 'same',
    source: 'evaluation',
    text: '查订单',
    expected: 'order.query',
  }
}

test('分组实验只按 A 线上、B 候选的实际样本计算，按样本计审批与拦截，按次数计计划调用', () => {
  const review = { ...good, approval: true, calls: ['query', 'send', 'notify'] }
  const rows = [
    sample('A', good, blocked),
    sample('A', blocked, good),
    sample('B', blocked, review),
    sample('B', blocked, good),
    sample('B', blocked, good),
  ]
  assert.equal(assignedOutcome(rows[1]), blocked)
  assert.equal(assignedOutcome(rows[2]), review)
  assert.deepEqual(
    armResults(rows).map(({ key, a, b, rate, delta }) => [key, a, b, rate, delta]),
    [
      ['count', 2, 3, false, 1],
      ['passed', 50, 100, true, 50],
      ['blocked', 50, 0, true, -50],
      ['approval', 0, 100 / 3, true, 100 / 3],
      ['calls', 0.5, 5 / 3, false, 5 / 3 - 0.5],
    ],
  )
})

test('旧样本无分组不归入任一组，缺组时保留空指标，不把缺失值视为零', () => {
  const legacy = sample(undefined, good, good)
  assert.equal(assignedOutcome(legacy), undefined)
  const metrics = armResults([legacy, sample('A', blocked, good)])
  assert.equal(metrics[0].b, 0)
  assert.equal(metrics[1].a, 0)
  assert.ok(metrics.slice(1).every((m) => m.b === null && m.delta === null))
  assert.ok(
    armResults([])
      .slice(1)
      .every((m) => m.a === null && m.b === null && m.delta === null),
  )
})
