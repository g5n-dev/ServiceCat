import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateTasks, type Task } from '../../server/tau2/schema.ts'
import { ScriptedAgent, type ScriptedAgentStep } from '../../server/tau2/agent.ts'
import { ScriptedUser } from '../../server/tau2/user.ts'
import { runSimulation, buildLineageRecord } from '../../server/tau2/runner.ts'
import { summarize, type MetricTrial } from '../../server/tau2/metrics.ts'
import { TrialStatus } from '../../server/tau2/protocol.ts'
import { buildRegressionCase } from '../../server/tau2/regression.ts'
import { attribute, primaryCause } from '../../server/tau2/attribution.ts'
import { dataDir } from '../../server/tau2/paths.ts'
import { getManifest } from '../../server/tau2/provenance.ts'

function loadMockTasks(): Task[] {
  return validateTasks(JSON.parse(readFileSync(join(dataDir(), 'domains/mock/tasks.json'), 'utf8')))
}

function goldSteps(task: Task): ScriptedAgentStep[] {
  const steps: ScriptedAgentStep[] = (task.evaluation_criteria?.actions ?? []).map((a) => ({
    toolCalls: [{ id: '', name: a.name, arguments: a.arguments, requestor: a.requestor }],
  }))
  steps.push({ content: 'Completed.', stop: true })
  return steps
}

function runAll(agentMode: 'gold' | 'stub', k: number) {
  const tasks = loadMockTasks()
  const records = []
  for (const task of tasks) {
    for (let trial = 0; trial < k; trial += 1) {
      const agent = agentMode === 'gold' ? new ScriptedAgent(goldSteps(task)) : new ScriptedAgent([{ content: 'I can help.', stop: true }])
      const user = new ScriptedUser(['Thank you.'])
      const output = runSimulation({
        task,
        domain: 'mock',
        language: 'en',
        dataDir: dataDir(),
        agent,
        user,
        trial,
        seed: 20260101 + trial,
        maxSteps: 8,
        now: () => 1_700_000_000_000,
      })
      records.push(buildLineageRecord({ task, domain: 'mock', language: 'en', dataDir: dataDir(), agent, user, trial, seed: 20260101 + trial, maxSteps: 8, now: () => 1_700_000_000_000 }, output))
    }
  }
  return records
}

function trialsOf(records: ReturnType<typeof runAll>): MetricTrial[] {
  return records.map((r) => ({
    taskId: r.task_id,
    domain: 'mock',
    language: 'en',
    trial: r.trial ?? 0,
    status: TrialStatus.SCORED,
    reward: r.reward_info?.reward ?? 0,
    rewardInfo: r.reward_info,
    simulationId: r.id,
    terminationReason: r.termination_reason,
  }))
}

// Strip random ids so two deterministic runs are comparable.
function stripIds(records: ReturnType<typeof runAll>) {
  return records.map(({ id, ...rest }) => ({
    ...rest,
    messages: rest.messages.map((m) => ({ ...m, tool_calls: (m.tool_calls ?? []).map((c) => ({ ...c, id: '' })) })),
  }))
}

test('two deterministic runs produce identical trajectories and rewards', () => {
  const first = runAll('gold', 2)
  const second = runAll('gold', 2)
  assert.deepEqual(stripIds(first), stripIds(second))
})

test('gold run scores a mixture of passes and failures; no infrastructure errors', () => {
  const records = runAll('gold', 3)
  const report = summarize(trialsOf(records), 3)
  assert.equal(report.errored, 0)
  const rewards = new Set(records.map((r) => r.reward_info?.reward))
  assert.ok(rewards.has(1), 'at least one full reward')
  assert.ok(rewards.has(0), 'at least one failure')
  assert.ok((report.meanReward ?? 0) > 0 && (report.meanReward ?? 0) < 1)
})

test('every failure carries a concrete primary attribution', () => {
  const tasks = new Map(loadMockTasks().map((t) => [t.id, t]))
  const records = runAll('stub', 1)
  for (const r of records) {
    const task = tasks.get(r.task_id)!
    const attributions = attribute(task.evaluation_criteria, r.reward_info, r.termination_reason)
    const primary = primaryCause(attributions)
    assert.ok(primary.cause !== 'unknown')
    if ((r.reward_info?.reward ?? 0) < 1) assert.equal(primary.passed, false)
  }
})

test('regression case keeps the tau2 envelope and a real trace-anchored selection', () => {
  const tasks = loadMockTasks()
  const records = runAll('stub', 1)
  const task = tasks.find((t) => t.id === records[0].task_id)!
  const trace = {
    sessionId: 'SC-TRACE1',
    messageId: 'msg-1',
    agentId: 'mia',
    serviceCatText: '取消订单 SC20260518',
    mappedRoute: 'order.cancel',
    actualRoute: 'unknown',
  } as const
  const c = buildRegressionCase(records[0], task, trace)
  assert.equal(c.serviceCatSelection.agentId, 'mia')
  assert.equal(c.serviceCatSelection.source.kind, 'turn')
  assert.equal(c.serviceCatSelection.source.sessionId, 'SC-TRACE1')
  assert.equal(c.serviceCatSelection.rows[0].id, 'msg-1')
  assert.equal(c.serviceCatSelection.rows[0].expected, 'order.cancel')
  assert.equal(c.envelope.sourceLink.sessionId, 'SC-TRACE1')
  assert.ok(c.envelope.cause)
  assert.ok(c.envelope.expectedActionSequence.length >= 0)
})

test('lineage references the recorded upstream commit and carries provenance', () => {
  const manifest = getManifest(dataDir())
  const records = runAll('gold', 1)
  for (const r of records) {
    assert.equal(r.upstream_commit, manifest.commit)
    assert.equal(r.adapter_version, manifest.adapterVersion)
  }
})
