/**
 * Re-export the registered ServiceCat regression cases produced by the real
 * local integration run, validating that every case carries a live source
 * link (session + message) and a replayed route/pass result.
 *
 * The cases are collected through the existing `/evaluations/collect` endpoint
 * and re-run through `/quality/compare` during `run-servicecat.ts`; this script
 * only reads back and flattens that persisted report.
 *
 * Usage:
 *   tsx scripts/tau2/regression-export.ts [--integration <json>] [--out <json>]
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resultsDir } from '../../server/tau2/paths.ts'
import { NO_OFFICIAL_SCORE_BANNER } from '../../server/tau2/provenance.ts'

const argv = process.argv.slice(2)
const get = (flag: string, fallback: string): string => {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : fallback
}
const integrationPath = get('--integration', join(resultsDir(), 'servicecat-integration.json'))
const outPath = get('--out', join(resultsDir(), 'regression-cases.json'))

if (!existsSync(integrationPath)) {
  throw new Error(`Missing integration report: ${integrationPath}\nRun: tsx scripts/tau2/run-servicecat.ts`)
}

const integration = JSON.parse(readFileSync(integrationPath, 'utf8'))
const cases: Array<any> = integration.report?.cases ?? []

const validated = cases.map((c) => {
  const source = (c.envelope?.sourceLink ?? {}) as { kind?: string; sessionId?: string; messageId?: string }
  const replay = (c.registration?.replay ?? null) as Record<string, unknown> | null
  const ok = Boolean(source.sessionId && source.messageId)
  return {
    taskId: c.envelope?.taskId,
    cause: c.envelope?.cause,
    reward: c.envelope?.reward,
    source,
    expected: c.serviceCatSelection?.rows?.[0]?.expected,
    replay: replay
      ? { evaluationId: replay.evaluationId, actual: replay.actual, passed: replay.passed, status: replay.status }
      : null,
    sourceLinkVerified: ok,
  }
})

const missingLink = validated.filter((c) => !c.sourceLinkVerified).length
const replayed = validated.filter((c) => c.replay).length

mkdirSync(resultsDir(), { recursive: true })
const payload = {
  banner: NO_OFFICIAL_SCORE_BANNER,
  source: integrationPath,
  total: validated.length,
  sourceLinkVerified: validated.length - missingLink,
  replayed,
  cases: validated,
}
writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
console.log(NO_OFFICIAL_SCORE_BANNER)
console.log(`Registered cases: ${validated.length} | source links verified: ${validated.length - missingLink} | replayed: ${replayed}`)
console.log(`Regression cases: ${outPath}`)
