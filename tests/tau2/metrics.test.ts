import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize, type MetricTrial } from '../../server/tau2/metrics.ts'
import { TrialStatus } from '../../server/tau2/protocol.ts'

function trial(taskId: string, trial: number, reward: number, status: (typeof TrialStatus)[keyof typeof TrialStatus] = TrialStatus.SCORED): MetricTrial {
  return {
    taskId,
    domain: 'mock',
    language: 'en',
    trial,
    status,
    reward,
    rewardInfo: null,
    simulationId: `${taskId}-${trial}`,
    terminationReason: 'agent_stop',
  }
}

test('Pass^3 is an all-k conjunction: every trial must fully pass', () => {
  const trials = [
    // A: all three pass
    trial('A', 0, 1), trial('A', 1, 1), trial('A', 2, 1),
    // B: two pass, one fails -> fails Pass^3
    trial('B', 0, 1), trial('B', 1, 0), trial('B', 2, 1),
    // C: all fail
    trial('C', 0, 0), trial('C', 1, 0), trial('C', 2, 0),
  ]
  const report = summarize(trials, 3)
  assert.equal(report.tasks.length, 3)
  assert.ok(Math.abs((report.meanReward ?? 0) - (1 + 2 / 3 + 0) / 3) < 1e-9)
  // Only A passes the all-3 conjunction; B has one failing trial despite two passes.
  assert.equal(report.passK, 1 / 3)
  assert.equal(report.scored, 9)
  assert.equal(report.tasks.find((t) => t.taskId === 'B')?.passAllK, false)
})

test('Pass^1 requires the first scored trial to fully pass', () => {
  const trials = [
    trial('A', 0, 0), trial('A', 1, 1), // later pass does not rescue k=1
    trial('B', 0, 1), trial('B', 1, 1),
  ]
  const report = summarize(trials, 1)
  assert.equal(report.passK, 1 / 2)
  assert.equal(report.tasks.find((t) => t.taskId === 'A')?.passAllK, false)
  assert.equal(report.tasks.find((t) => t.taskId === 'B')?.passAllK, true)
})

test('Pass^2 requires both scored trials to fully pass (counterexamples)', () => {
  const trials = [
    trial('A', 0, 1), trial('A', 1, 1), // pass
    trial('B', 0, 1), trial('B', 1, 0), // fail: second fails
    trial('C', 0, 0), trial('C', 1, 1), // fail: first fails
  ]
  const report = summarize(trials, 2)
  assert.equal(report.passK, 1 / 3)
  assert.equal(report.tasks.find((t) => t.taskId === 'B')?.passAllK, false)
  assert.equal(report.tasks.find((t) => t.taskId === 'C')?.passAllK, false)
})

test('Pass^3 fails on any single failing trial', () => {
  const trials = [
    trial('A', 0, 1), trial('A', 1, 1), trial('A', 2, 1),
    trial('B', 0, 1), trial('B', 1, 1), trial('B', 2, 0),
  ]
  const report = summarize(trials, 3)
  assert.equal(report.passK, 1 / 2)
})

test('a non-unit reward is not a full pass', () => {
  const report = summarize([trial('A', 0, 0.5), trial('A', 1, 1)], 2)
  assert.equal(report.tasks[0].passAllK, false)
  assert.equal(report.tasks[0].bestReward, 1)
})

test('errored trials are excluded from the scored denominator', () => {
  const trials = [trial('A', 0, 1), trial('B', 0, 0, TrialStatus.ERROR)]
  const report = summarize(trials, 3)
  assert.equal(report.errored, 1)
  assert.equal(report.tasks.find((t) => t.taskId === 'B')?.meanReward, null)
  assert.equal(report.meanReward, 1)
  assert.equal(report.passK, 1)
})
