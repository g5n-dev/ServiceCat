/**
 * Load and schema-validate every vendored upstream τ²-bench task collection.
 *
 * This parses and schema-checks the bundled task sets; it does not construct
 * any environment or produce a score. Per-domain counts are measured from the
 * vendored files and compared against the upstream counts recorded in the
 * manifest.
 *
 * Usage:
 *   tsx scripts/tau2/load-tasks.ts
 *   tsx scripts/tau2/load-tasks.ts --index <path>
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadAllDomains } from '../../server/tau2/load.ts'
import { dataDir, resultsDir } from '../../server/tau2/paths.ts'
import { listRegistrations } from '../../server/tau2/registry.ts'
import { getManifest, NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'

const args = process.argv.slice(2)
const indexIdx = args.indexOf('--index')
const indexPath = indexIdx >= 0 ? args[indexIdx + 1] : join(resultsDir(), 'task-index.json')

const manifest = getManifest(dataDir())
const domains = loadAllDomains(dataDir())

const index = domains.map((d) => ({
  domain: d.domain,
  file: d.file,
  status: d.status,
  upstreamTaskCount: d.upstreamTaskCount,
  bundledTaskCount: d.bundledTaskCount,
  valid: d.tasks.length,
  failed: d.errors.length,
  errors: d.errors,
  taskIds: d.tasks.map((t) => t.id),
}))

for (const d of domains) {
  console.log(
    `[${d.domain}] ${d.tasks.length} valid / ${d.errors.length} failed (upstream ${d.upstreamTaskCount}${
      d.bundledTaskCount !== d.upstreamTaskCount ? `, vendored ${d.bundledTaskCount}` : ''
    })`,
  )
  for (const e of d.errors.slice(0, 5)) console.log(`  - ${e.id}: ${e.message}`)
}

console.log('\nDomains whose Python environment is not re-implemented:')
for (const r of listRegistrations().filter((r) => r.status !== 'wired')) {
  console.log(`  - ${r.domain}: upstream ${r.upstreamTaskCount} tasks, vendored ${r.bundledTaskCount} (${r.note})`)
}

mkdirSync(resultsDir(), { recursive: true })
writeFileSync(
  indexPath,
  JSON.stringify(
    {
      banner: NO_OFFICIAL_SCORE_BANNER,
      upstream: { sourceUrl: manifest.sourceUrl, commit: manifest.commit, commitDate: manifest.commitDate },
      domains: index,
    },
    null,
    2,
  ) + '\n',
  'utf8',
)
console.log(`\nWrote normalized index: ${indexPath}`)
