/**
 * Run the real local ServiceCat integration over bundled mock τ²-bench tasks.
 *
 * Boots an isolated ServiceCat workspace, drives a real session/message/intent/
 * task/approval/decision trace per task, and registers failed routings into the
 * existing regression pipeline. No cloud model is called; no official score is
 * produced.
 *
 * Usage:
 *   tsx scripts/tau2/run-servicecat.ts
 *   tsx scripts/tau2/run-servicecat.ts --approve-writes
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { validateTasks } from '../../server/tau2/schema.ts'
import { runIntegration } from '../../server/tau2/integration.ts'
import { dataDir, resultsDir } from '../../server/tau2/paths.ts'
import { getManifest, NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'

const args = process.argv.slice(2)
const approveWrites = !args.includes('--no-approve')

const manifest = getManifest(dataDir())
const tasks = validateTasks(JSON.parse(readFileSync(join(dataDir(), 'domains/mock/tasks.json'), 'utf8')))

const { serviceCat, report } = await runIntegration(tasks, { approveWrites })

const agents = serviceCat.agents()
await serviceCat.close()

mkdirSync(resultsDir(), { recursive: true })
const out = join(resultsDir(), 'servicecat-integration.json')
writeFileSync(
  out,
  JSON.stringify(
    {
      banner: NO_OFFICIAL_SCORE_BANNER,
      upstream: { sourceUrl: manifest.sourceUrl, commit: manifest.commit, commitDate: manifest.commitDate },
      adapter: { version: manifest.adapterVersion, integration: 'local-loopback', approveWrites },
      agents,
      report,
    },
    null,
    2,
  ) + '\n',
  'utf8',
)

console.log(NO_OFFICIAL_SCORE_BANNER)
console.log(`Upstream commit: ${manifest.commit} (${manifest.commitDate})`)
console.log(`Traced: ${report.counts.traced} | replay passed: ${report.counts.replayPassed} | failed: ${report.counts.replayFailed} | registered: ${report.counts.registered}`)
console.log(`Results: ${out}`)
