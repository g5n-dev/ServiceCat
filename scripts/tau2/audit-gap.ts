/**
 * Render the adapter gap matrix to JSON for the audit report.
 *
 * Usage: tsx scripts/tau2/audit-gap.ts
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { GAP_MATRIX, summary } from '../../server/tau2/gap.ts'
import { resultsDir } from '../../server/tau2/paths.ts'
import { getManifest, NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'
import { dataDir } from '../../server/tau2/paths.ts'

const manifest = getManifest(dataDir())
const payload = {
  banner: NO_OFFICIAL_SCORE_BANNER,
  upstream: { sourceUrl: manifest.sourceUrl, commit: manifest.commit, commitDate: manifest.commitDate },
  summary: summary(),
  items: GAP_MATRIX,
}
mkdirSync(resultsDir(), { recursive: true })
const out = join(resultsDir(), 'gap-matrix.json')
writeFileSync(out, JSON.stringify(payload, null, 2) + '\n', 'utf8')
console.log(NO_OFFICIAL_SCORE_BANNER)
console.log(`Gap summary: ${JSON.stringify(summary())}`)
console.log(`Gap matrix: ${out}`)
