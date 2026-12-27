import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { readFileSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { buildLeaderboard, CORE_DOMAINS } from '../../server/tau2/leaderboard.ts'
import { leaderboardDir } from '../../server/tau2/paths.ts'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempSnapshot(manifest: unknown, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tau2-lb-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
  return dir
}

const AUDIT_DATE = '2026-12-27'
const matrix = buildLeaderboard(leaderboardDir(), AUDIT_DATE)

test('primary matrix: 8 submissions / 7 dedup models, ordered by overall pass_1', () => {
  assert.equal(matrix.counts.primarySubmissions, 8)
  assert.equal(matrix.counts.primaryDedupModels, 7)
  const expected = [
    'Qwen3.5-397B-A17B',
    'Claude Opus 4.5',
    'GPT-5.2',
    'Gemini 3 Flash',
    'Gemini 3 Pro',
    'GLM-5',
    'Claude Sonnet 4.5',
    'GPT-5.2',
  ]
  assert.deepEqual(matrix.primaryStandard.map((e) => e.displayName), expected)
  const overall = matrix.primaryStandard.map((e) => Math.round((e.overall?.pass_1 ?? 0) * 10) / 10)
  assert.deepEqual(overall, [87.9, 85.3, 84.8, 83.5, 82.5, 81.0, 76.4, 61.6])
})

test('primary only contains current Standard with full three-domain coverage', () => {
  for (const e of matrix.primaryStandard) {
    assert.equal(e.group, 'current')
    assert.equal(e.submissionType, 'standard')
    assert.equal(e.agentSystem, false)
    assert.equal(e.callableModel, false)
    for (const d of CORE_DOMAINS) assert.ok(e.domains[d]?.pass_1 !== null, `${e.dirId} missing ${d}`)
    assert.ok(e.overall)
  }
  const legacyInPrimary = matrix.primaryStandard.some((e) => e.group === 'legacy')
  const customInPrimary = matrix.primaryStandard.some((e) => e.submissionType === 'custom')
  assert.equal(legacyInPrimary, false)
  assert.equal(customInPrimary, false)
})

test('API ids are taken verbatim from notes; never guessed from display name', () => {
  const byDir = Object.fromEntries(matrix.primaryStandard.map((e) => [e.dirId, e]))
  assert.equal(byDir['gemini-3-flash_sierra_2026-03-02'].apiModel, 'vertex_ai/gemini-3-flash-preview')
  assert.equal(byDir['gemini-3-pro_sierra_2026-03-02'].apiModel, 'vertex_ai/gemini-3-pro-preview')
  assert.equal(byDir['claude-sonnet-4-5_sierra_2026-02-26'].apiModel, 'claude-sonnet-4-5-20250929')
  const explicit = matrix.primaryStandard.filter((e) => e.apiModel !== null).length
  assert.equal(explicit, 3)
  for (const e of matrix.primaryStandard) {
    if (e.apiModel === null) assert.equal(e.apiModelStatus, 'unknown')
    if (e.displayName) {
      const slug = e.displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      assert.notEqual(e.apiModel, slug)
    }
  }
  // Qwen is self-hosted vLLM; no API id.
  const qwen = byDir['qwen3.5-397b-a17b-think_sierra_2026-03-02']
  assert.equal(qwen.apiModel, null)
  assert.equal(qwen.deployment, 'self-hosted vLLM')
})

test('no entry exposes a callable public endpoint; announcement URL is marketing only', () => {
  assert.equal(matrix.counts.primaryNoCallableEndpoint, matrix.counts.primarySubmissions)
  for (const e of matrix.primaryStandard) {
    assert.equal(e.callableModel, false)
    assert.ok(e.announcementUrl === null || typeof e.announcementUrl === 'string')
  }
})

test('every primary entry uses the gpt-5.2 user simulator; lineage retained', () => {
  for (const e of matrix.primaryStandard) {
    assert.equal(e.lineage.userSimulator, 'gpt-5.2')
    assert.ok(e.lineage.benchmarkVersion === '1.0.1' || e.lineage.benchmarkVersion === null)
    assert.ok(typeof e.lineage.notes === 'string')
    assert.ok(e.lineage.trials === 4 || e.lineage.trials === null)
  }
})

test('overall is the unweighted mean of the three core domain pass_k', () => {
  const sample = matrix.primaryStandard.find((e) => e.dirId === 'claude-opus-4-5_sierra_2026-02-26')
  assert.ok(sample)
  const mean = CORE_DOMAINS.reduce((s, d) => s + (sample.domains[d]?.pass_1 ?? 0), 0) / 3
  assert.ok(Math.abs((sample.overall?.pass_1 ?? 0) - mean) < 1e-9)
})

test('excluded audit separates banking-only, partial-core (RAFT), and legacy', () => {
  const reasons = matrix.excluded.reduce((acc, e) => {
    acc[e.reason] = (acc[e.reason] ?? 0) + 1
    return acc
  }, {} as Record<string, number>)
  assert.ok((reasons['banking-only'] ?? 0) >= 1)
  assert.ok((reasons['partial-core'] ?? 0) >= 1)
  assert.ok((reasons['legacy'] ?? 0) >= 1)
  const raft = matrix.excluded.find((e) => e.dirId === 'raft-30b-a3b_neu_2026-04-29')
  assert.equal(raft?.reason, 'partial-core')
  // RAFT must not appear in primary.
  assert.equal(matrix.primaryStandard.some((e) => e.dirId === raft!.dirId), false)
})

test('per-entry source hash recomputes from the vendored submission.json', () => {
  for (const e of matrix.scanEntries) {
    const file = join(leaderboardDir(), e.sourceFile)
    assert.ok(existsSync(file), `${e.dirId} source missing`)
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
    assert.equal(hash, e.sourceHash)
  }
})

test('hard fail: a manifest-referenced submission.json that is missing raises (no silent missing-file snapshot)', () => {
  const dir = makeTempSnapshot(
    { submissions: ['ghost-model_org_2026-01-01'], legacy_submissions: [] },
    {},
  )
  assert.throws(
    () => buildLeaderboard(dir, AUDIT_DATE),
    /Missing submission.json for manifest entry ghost-model_org_2026-01-01/,
  )
})

test('hard fail: an invalid submission.json raises instead of producing an empty matrix', () => {
  const dir = makeTempSnapshot(
    { submissions: ['broken-model_org_2026-01-01'], legacy_submissions: [] },
    { 'submissions/broken-model_org_2026-01-01/submission.json': '{ not valid json' },
  )
  assert.throws(
    () => buildLeaderboard(dir, AUDIT_DATE),
    /Invalid submission JSON for broken-model_org_2026-01-01/,
  )
})

test('hard fail: an invalid manifest.json raises', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tau2-lb-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'manifest.json'), '{ broken')
  assert.throws(() => buildLeaderboard(dir, AUDIT_DATE), /manifest unreadable or invalid/)
})

test('hard fail: a snapshot with no current Standard core entry raises rather than an empty primary', () => {
  const bankingOnly = {
    model_name: 'Banking Only',
    model_organization: 'X',
    submission_type: 'standard',
    modality: 'text',
    results: { banking_knowledge: { pass_1: 50, pass_2: 40, pass_3: 30, pass_4: 20, cost: 0.1 } },
    methodology: { tau2_bench_version: '1.0.1', user_simulator: 'gpt-5.2' },
  }
  const dir = makeTempSnapshot(
    { submissions: ['banking-only_org_2026-01-01'], legacy_submissions: [] },
    { 'submissions/banking-only_org_2026-01-01/submission.json': JSON.stringify(bankingOnly) },
  )
  assert.throws(() => buildLeaderboard(dir, AUDIT_DATE), /no current Standard core entries/)
})
