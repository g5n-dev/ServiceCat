// Deterministic offline race gate: run the same fixture dataset against local
// fixture providers, score with the race engine, and exit non-zero on
// regression. No cloud credential, no network call.
//
// Usage:
//   npx tsx scripts/race-gate.ts [--scenario good|flaky|empty] [--json]
//     [--artifact-dir <dir>] [--baseline-contract 0.6] [--baseline-completeness 0.5]
//
// Exit codes mirror a CI compare gate: 0 pass · 1 fail · 2 warn · 3 insufficient evidence.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runRace, summarizeGate, type RaceModel } from '../server/race.ts'
import { defaultFixtureScripts, fixtureTransport, gateDataset, type FixtureScript } from '../server/raceFixtures.ts'

const argv = process.argv.slice(2)
const flag = (name: string, fallback?: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const scenario = flag('--scenario', 'good')
const artifactDir = flag('--artifact-dir')
const baseline = {
  contract: Number(flag('--baseline-contract', '0.6')),
  completeness: Number(flag('--baseline-completeness', '0.5')),
}

const allModels: RaceModel[] = [
  { id: 'fixture-good-a', provider: 'openai', model: 'fixture-good-a', baseUrl: 'local-fixture', kind: 'chat' },
  { id: 'fixture-good-b', provider: 'anthropic', model: 'fixture-good-b', baseUrl: 'local-fixture', kind: 'chat' },
  { id: 'fixture-flaky', provider: 'ollama', model: 'fixture-flaky', baseUrl: 'local-fixture', kind: 'chat' },
]

const scenarios: Record<string, { scripts: Record<string, FixtureScript>; models: RaceModel[] }> = {
  good: { scripts: defaultFixtureScripts, models: allModels.slice(0, 2) },
  flaky: {
    scripts: {
      'fixture-good-a': { kind: 'upstream', error: '场景夹具：上游 500' },
      'fixture-good-b': { reply: '订单', tokens: { input: 10, output: 1 } },
      'fixture-flaky': { kind: 'timeout' },
    },
    models: allModels,
  },
  empty: { scripts: {}, models: allModels },
}
const active = scenarios[scenario as keyof typeof scenarios] ?? scenarios.good
const transport = fixtureTransport(active.scripts)

const perCase = []
for (const item of gateDataset) {
  perCase.push(await runRace({ models: active.models, input: item, transport, transportKind: 'fixture' }))
}
const summary = summarizeGate(perCase, baseline)

if (artifactDir) {
  mkdirSync(artifactDir, { recursive: true })
  for (const report of perCase) {
    writeFileSync(join(artifactDir, report.caseKey + '.json'), JSON.stringify(report, null, 2))
  }
  writeFileSync(join(artifactDir, 'gate-summary.json'), JSON.stringify(summary, null, 2))
}

console.log(JSON.stringify({ scenario, baseline, ...summary, cases: perCase.length }, null, 2))
process.exitCode = summary.exitCode
