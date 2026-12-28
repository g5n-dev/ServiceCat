/**
 * Run the deterministic τ²-bench adapter over bundled mock tasks.
 *
 * This validates the adapter pipeline with a deterministic environment and a
 * scripted user. It does NOT call any model, cloud service, or the official
 * evaluator. Two agent seams are available:
 *   - gold: replays each task's reference actions (oracle used only to verify
 *     the evaluator can award a full reward on a correct trajectory).
 *   - stub: a minimal acknowledgment agent that makes no tool calls, used to
 *     exercise the failure path and regression export.
 *
 * Usage:
 *   tsx scripts/tau2/run-deterministic.ts --agent stub --k 3
 *   tsx scripts/tau2/run-deterministic.ts --agent gold --k 3
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { validateTasks, type Task } from '../../server/tau2/schema.ts'
import { ScriptedAgent, type ScriptedAgentStep } from '../../server/tau2/agent.ts'
import { createSimulator, resolveSimulatorModel } from '../../server/tau2/user.ts'
import { runSimulation, buildLineageRecord } from '../../server/tau2/runner.ts'
import { summarize, type MetricTrial } from '../../server/tau2/metrics.ts'
import { loadLineage, writeLineage, type LineageRecord } from '../../server/tau2/lineage.ts'
import { dataDir, resultsDir } from '../../server/tau2/paths.ts'
import { getManifest, NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'
import { TrialStatus } from '../../server/tau2/protocol.ts'

function parseArgs(argv: string[]): { agent: 'gold' | 'stub'; k: number; maxSteps: number } {
  const get = (flag: string, fallback: string) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : fallback
  }
  const agent = get('--agent', 'stub') === 'gold' ? 'gold' : 'stub'
  return { agent, k: Number(get('--k', '3')), maxSteps: Number(get('--max-steps', '8')) }
}

function goldSteps(task: Task): ScriptedAgentStep[] {
  const steps: ScriptedAgentStep[] = (task.evaluation_criteria?.actions ?? []).map((a) => ({
    toolCalls: [{ id: '', name: a.name, arguments: a.arguments, requestor: a.requestor }],
  }))
  steps.push({ content: 'Completed.', stop: true })
  return steps
}

function stubSteps(): ScriptedAgentStep[] {
  return [{ content: 'I can help with that.', stop: true }]
}

const { agent, k, maxSteps } = parseArgs(process.argv.slice(2))
const mockPath = join(dataDir(), 'domains/mock/tasks.json')
if (!existsSync(mockPath)) throw new Error(`Missing bundled task file: ${mockPath}`)
const tasks = validateTasks(JSON.parse(readFileSync(mockPath, 'utf8')))
const manifest = getManifest(dataDir())

const records: LineageRecord[] = []
const fixedClock = () => 1_700_000_000_000
// Deterministic local run: no simulator model or API key is configured, so the
// resolver selects the deterministic scripted user. The resolution is recorded
// in the results for audit.
const simulatorResolution = resolveSimulatorModel({})

for (const task of tasks) {
  for (let trial = 0; trial < k; trial += 1) {
    const adapterAgent = agent === 'gold' ? new ScriptedAgent(goldSteps(task)) : new ScriptedAgent(stubSteps())
    const simulator = createSimulator(['Thank you, that is all.'], simulatorResolution)
    const output = runSimulation({
      task,
      domain: 'mock',
      language: 'en',
      dataDir: dataDir(),
      agent: adapterAgent,
      user: simulator.simulator,
      trial,
      seed: 20260101 + trial,
      maxSteps,
      now: fixedClock,
    })
    records.push(buildLineageRecord({ task, domain: 'mock', language: 'en', dataDir: dataDir(), agent: adapterAgent, user: simulator.simulator, trial, seed: 20260101 + trial, maxSteps, now: fixedClock }, output))
  }
}

const trials: MetricTrial[] = records.map((r) => ({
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

const report = summarize(trials, k)

mkdirSync(resultsDir(), { recursive: true })
const lineagePath = join(resultsDir(), `lineage-${agent}-k${k}.jsonl`)
const resultsPath = join(resultsDir(), `results-${agent}-k${k}.json`)
writeLineage(lineagePath, records)

const results = {
  banner: NO_OFFICIAL_SCORE_BANNER,
  upstream: { sourceUrl: manifest.sourceUrl, commit: manifest.commit, commitDate: manifest.commitDate },
  adapter: { version: manifest.adapterVersion, agent, k, maxSteps, mode: 'text', domain: 'mock' },
  simulator: simulatorResolution,
  counts: {
    trials: report.trials,
    scored: report.scored,
    errored: report.errored,
    unscored: report.unscored,
    missing: report.missing,
    tasks: report.tasks.length,
  },
  meanReward: report.meanReward,
  passK: report.passK,
  k: report.k,
  threshold: report.threshold,
  perTask: report.tasks.map((t) => ({
    taskId: t.taskId,
    scored: t.scored,
    meanReward: t.meanReward,
    bestReward: t.bestReward,
    passAllK: t.passAllK,
  })),
}
writeFileSync(resultsPath, JSON.stringify(results, null, 2) + '\n', 'utf8')

// Re-read the lineage to prove the JSONL round-trips.
const roundTrip = loadLineage(lineagePath)
console.log(NO_OFFICIAL_SCORE_BANNER)
console.log(`Upstream commit: ${manifest.commit} (${manifest.commitDate})`)
console.log(`Agent: ${agent} | k=${k} | tasks=${report.tasks.length} | trials=${report.trials} | scored=${report.scored}`)
console.log(`Mean reward (official-style average): ${report.meanReward ?? 'n/a'}`)
console.log(`Pass^${k}: ${report.passK ?? 'n/a'}`)
console.log(`Lineage records written/read: ${records.length}/${roundTrip.length}`)
console.log(`Results: ${resultsPath}`)
console.log(`Lineage: ${lineagePath}`)
