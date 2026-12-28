/**
 * Build the official τ²-bench core leaderboard matrix from the vendored
 * submissions snapshot.
 *
 * Output: `data/tau2/leaderboard-core.json` (reproducible; source file hashes
 * are recorded per entry). This matrix is a read-only reference to official
 * published scores; it is NOT a ServiceCat local run and must never be
 * presented as our own benchmark result.
 *
 * Usage:
 *   tsx scripts/tau2/build-leaderboard.ts
 *   tsx scripts/tau2/build-leaderboard.ts --upstream <upstream-checkout-web/leaderboard/public/submissions>
 */

import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildLeaderboard } from '../../server/tau2/leaderboard.ts'
import { dataDir, leaderboardDir } from '../../server/tau2/paths.ts'
import { getManifest, NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'

// Date the official published scores were audited against this snapshot.
const AUDIT_DATE = '2026-12-27'

const argv = process.argv.slice(2)
const upstreamIdx = argv.indexOf('--upstream')
const lbDir = upstreamIdx >= 0 ? argv[upstreamIdx + 1] : leaderboardDir()

if (!existsSync(join(lbDir, 'manifest.json'))) {
  throw new Error(`Missing leaderboard manifest: ${join(lbDir, 'manifest.json')}`)
}

const manifest = getManifest(dataDir())
const matrix = buildLeaderboard(lbDir, AUDIT_DATE)

const output = {
  banner: NO_OFFICIAL_SCORE_BANNER,
  upstream: { sourceUrl: manifest.sourceUrl, commit: manifest.commit, commitDate: manifest.commitDate },
  isolation:
    'Official published reference scores only. Not a ServiceCat local run; not a pass/SOTA claim. Primary matrix = current Standard only; legacy/custom/partial-core/banking-only are listed separately in scanEntries/excluded. Scores are not compared across benchmark versions.',
  ...matrix,
}

const outPath = join(dataDir(), 'leaderboard-core.json')
mkdirSync(dataDir(), { recursive: true })
writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8')

console.log(NO_OFFICIAL_SCORE_BANNER)
console.log(`Primary: ${matrix.counts.primarySubmissions} submissions / ${matrix.counts.primaryDedupModels} models`)
console.log(`Primary missing API id: ${matrix.counts.primaryMissingApiModel} | no callable endpoint: ${matrix.counts.primaryNoCallableEndpoint}`)
console.log(`Scan core entries: ${matrix.counts.scanCoreEntries} | excluded: ${matrix.counts.excludedTotal}`)
console.log(`Matrix: ${outPath}`)
