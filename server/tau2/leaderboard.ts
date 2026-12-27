/**
 * Official τ²-bench core leaderboard matrix extraction (Sierra upstream only).
 *
 * Primary matrix (`primaryStandard`) is restricted to CURRENT Standard
 * submissions covering all three core text domains — retail, airline, telecom.
 * The remaining scan evidence (custom/agent-system, partial-core, legacy,
 * banking-only, voice, demo) is retained in `scanEntries`/`excluded` for audit
 * and is NOT mixed into the primary 7-model / 8-submission matrix.
 *
 * Source: upstream commit recorded in `data/tau2/upstream-manifest.json`,
 * `web/leaderboard/public/submissions/`.
 *
 * Model identity discipline (never guess)
 * --------------------------------------
 * The submission JSON carries a display name + org label, but most expose NO
 * provider API model ID. The ID is taken verbatim from `methodology.notes` only
 * when an explicit token is present:
 *   - `vertex_ai/<id>` (Google Vertex deployments)
 *   - `(<claude-...>)` (Anthropic dated model id in parens)
 * Otherwise `apiModel` is null and `apiModelStatus` is `unknown`. Display names
 * are never lower-cased / hyphenated to fake an ID. A `custom` submission is an
 * agent system (`agentSystem=true`, `callableModel=false`).
 *
 * Overall score (mirrors upstream Leaderboard.jsx): unweighted mean of the
 * three core domain pass_k, only when all three have data; otherwise null.
 * Scores are never ranked or compared across benchmark versions.
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const CORE_DOMAINS = ['retail', 'airline', 'telecom'] as const
export type CoreDomain = (typeof CORE_DOMAINS)[number]

export const CORE_CATALOG = {
  key: 'core',
  label: 'τ²-bench',
  note: 'Text · retail, airline, telecom',
  modality: 'text' as const,
  domains: [...CORE_DOMAINS],
  groups: ['current', 'legacy'] as const,
  sourceUrl: 'https://github.com/sierra-research/tau2-bench',
}

export interface DomainResult {
  pass_1: number | null
  pass_2: number | null
  pass_3: number | null
  pass_4: number | null
  cost: number | null
}

export interface Reference {
  title: string | null
  url: string | null
  type: string | null
}

export type SubmissionType = 'standard' | 'custom' | null
export type LeaderboardGroup = 'current' | 'legacy'
export type ApiModelStatus = 'explicit-id' | 'unknown'

export interface EntryLineage {
  benchmarkVersion: string | null
  evaluationDate: string | null
  submissionDate: string | null
  userSimulator: string | null
  trials: number | null
  seed: number | null
  agentReasoningEffort: string | null
  temperature: number | null
  topP: number | null
  retrievalConfig: string | null
  notes: string | null
}

export interface LeaderboardEntry {
  dirId: string
  displayName: string | null
  /** Display org label only; not a verified provider API id. */
  providerName: string | null
  submittingOrganization: string | null
  submissionType: SubmissionType
  group: LeaderboardGroup
  /** Explicit API model id only when present in notes; otherwise null. */
  apiModel: string | null
  apiModelStatus: ApiModelStatus
  /** Deployment context (e.g. self-hosted vLLM); not an endpoint. */
  deployment: string | null
  agentSystem: boolean
  callableModel: false
  /** Marketing / announcement link only; never treated as a callable endpoint. */
  announcementUrl: string | null
  domains: Record<CoreDomain, DomainResult | null>
  overall: DomainResult | null
  references: Reference[]
  lineage: EntryLineage
  sourceFile: string
  sourceHash: string
}

export interface ExcludedEntry {
  dirId: string
  reason: 'voice' | 'demo' | 'banking-only' | 'partial-core' | 'legacy'
  group: LeaderboardGroup | 'unknown'
  detail?: string
}

export interface LeaderboardMatrix {
  catalog: typeof CORE_CATALOG
  auditDate: string
  primaryStandard: LeaderboardEntry[]
  scanEntries: LeaderboardEntry[]
  excluded: ExcludedEntry[]
  counts: {
    primarySubmissions: number
    primaryDedupModels: number
    primaryMissingApiModel: number
    /** True: no entry exposes a directly callable public endpoint. */
    primaryNoCallableEndpoint: number
    scanCoreEntries: number
    excludedTotal: number
  }
}

interface RawSubmission {
  model_name?: string | null
  model_organization?: string | null
  submitting_organization?: string | null
  submission_date?: string | null
  submission_type?: string | null
  modality?: string | null
  references?: Reference[] | null
  results?: Record<string, Record<string, unknown> | null> | null
  methodology?: {
    evaluation_date?: string | null
    tau2_bench_version?: string | null
    user_simulator?: string | null
    notes?: string | null
  } | null
  model_release?: { announcement_url?: string | null } | null
}

function toDomainResult(raw: Record<string, unknown> | null | undefined): DomainResult | null {
  if (!raw) return null
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)
  return {
    pass_1: num(raw.pass_1),
    pass_2: num(raw.pass_2),
    pass_3: num(raw.pass_3),
    pass_4: num(raw.pass_4),
    cost: num(raw.cost),
  }
}

function hasCoreResult(results: RawSubmission['results'], domain: CoreDomain): boolean {
  const r = results?.[domain]
  return !!r && [r.pass_1, r.pass_2, r.pass_3, r.pass_4].some((v) => typeof v === 'number')
}

function fullCoreCoverage(results: RawSubmission['results']): boolean {
  return CORE_DOMAINS.every((d) => hasCoreResult(results, d))
}

function overallFrom(domains: Record<CoreDomain, DomainResult | null>): DomainResult | null {
  const byPass = (k: 'pass_1' | 'pass_2' | 'pass_3' | 'pass_4'): number | null => {
    const vals = CORE_DOMAINS.map((d) => domains[d]?.[k]).filter((v): v is number => typeof v === 'number')
    if (vals.length !== CORE_DOMAINS.length) return null
    return vals.reduce((s, v) => s + v, 0) / vals.length
  }
  const costVals = CORE_DOMAINS.map((d) => domains[d]?.cost).filter((v): v is number => typeof v === 'number')
  if ([byPass('pass_1'), byPass('pass_2'), byPass('pass_3'), byPass('pass_4')].every((v) => v === null)) {
    return null
  }
  return {
    pass_1: byPass('pass_1'),
    pass_2: byPass('pass_2'),
    pass_3: byPass('pass_3'),
    pass_4: byPass('pass_4'),
    cost: costVals.length === CORE_DOMAINS.length ? costVals.reduce((s, v) => s + v, 0) / costVals.length : null,
  }
}

function extractApiModel(notes: string | null): { apiModel: string | null; deployment: string | null } {
  if (!notes) return { apiModel: null, deployment: null }
  const vertex = notes.match(/vertex_ai\/[a-z0-9_-]+/)
  const claude = notes.match(/\((claude-[a-z0-9-]+)\)/)
  const id = vertex?.[0] ?? claude?.[1] ?? null
  const deployment = /self-hosted via vLLM/i.test(notes) ? 'self-hosted vLLM' : null
  return { apiModel: id, deployment }
}

function parseLineage(json: RawSubmission): EntryLineage {
  const notes = json.methodology?.notes ?? null
  const num = (re: RegExp): number | null => {
    const m = notes?.match(re)
    return m && m[1] !== undefined ? Number(m[1]) : null
  }
  const retailRetrieval = json.results?.retail?.retrieval_config
  return {
    benchmarkVersion: json.methodology?.tau2_bench_version ?? null,
    evaluationDate: json.methodology?.evaluation_date ?? null,
    submissionDate: json.submission_date ?? null,
    userSimulator: json.methodology?.user_simulator ?? null,
    trials: num(/(\d+) trials/),
    seed: num(/Seed:\s*(\d+)/),
    agentReasoningEffort: notes?.match(/reasoning_effort:\s*(\w+)/)?.[1] ?? null,
    temperature: num(/Temperature:\s*([0-9.]+)/),
    topP: num(/top_p:\s*([0-9.]+)/),
    retrievalConfig: typeof retailRetrieval === 'string' ? retailRetrieval : null,
    notes,
  }
}

/** Resolve a submission.json in either the vendored (`submissions/<dir>`) or upstream layout. */
function resolveSubmission(leaderboardDir: string, dir: string): { abs: string; rel: string } {
  const vendored = join(leaderboardDir, 'submissions', dir, 'submission.json')
  if (existsSync(vendored)) return { abs: vendored, rel: `submissions/${dir}/submission.json` }
  const upstream = join(leaderboardDir, dir, 'submission.json')
  return { abs: upstream, rel: `${dir}/submission.json` }
}

export interface ManifestShape {
  submissions: string[]
  legacy_submissions: string[]
  voice_submissions?: string[]
  voice_v2_submissions?: string[]
  voice_v2_domain_submissions?: string[]
}

/** Load and split the core matrix from a vendored (or upstream) submissions directory. */
export function buildLeaderboard(leaderboardDir: string, auditDate: string): LeaderboardMatrix {
  const manifestPath = join(leaderboardDir, 'manifest.json')
  let manifest: ManifestShape
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestShape
  } catch (error) {
    throw new Error(`Leaderboard manifest unreadable or invalid: ${manifestPath}: ${error instanceof Error ? error.message : error}`)
  }

  const groups: Array<[LeaderboardGroup, string[]]> = [
    ['current', manifest.submissions ?? []],
    ['legacy', manifest.legacy_submissions ?? []],
  ]

  const scanEntries: LeaderboardEntry[] = []
  const excluded: ExcludedEntry[] = []

  const makeEntry = (dir: string, group: LeaderboardGroup, raw: Buffer, json: RawSubmission, rel: string): LeaderboardEntry => {
    const results = json.results ?? {}
    const domains = Object.fromEntries(
      CORE_DOMAINS.map((d) => [d, toDomainResult(results[d])]),
    ) as Record<CoreDomain, DomainResult | null>
    const submissionType: SubmissionType =
      json.submission_type === 'standard' || json.submission_type === 'custom' ? json.submission_type : null
    const { apiModel, deployment } = extractApiModel(json.methodology?.notes ?? null)
    return {
      dirId: dir,
      displayName: json.model_name ?? null,
      providerName: json.model_organization ?? null,
      submittingOrganization: json.submitting_organization ?? null,
      submissionType,
      group,
      apiModel,
      apiModelStatus: apiModel ? 'explicit-id' : 'unknown',
      deployment,
      agentSystem: submissionType === 'custom',
      callableModel: false,
      announcementUrl: json.model_release?.announcement_url ?? null,
      domains,
      overall: overallFrom(domains),
      references: (json.references ?? []).map((r) => ({
        title: r?.title ?? null,
        url: r?.url ?? null,
        type: r?.type ?? null,
      })),
      lineage: parseLineage(json),
      sourceFile: rel,
      sourceHash: createHash('sha256').update(raw).digest('hex'),
    }
  }

  for (const [group, dirs] of groups) {
    for (const dir of dirs) {
      const { abs: file, rel } = resolveSubmission(leaderboardDir, dir)
      if (!existsSync(file)) {
        // Hard failure: a manifest-referenced submission must be present. We must
        // never emit an "empty primary / excluded=missing-file" snapshot that
        // could be mistaken for a real leaderboard result.
        throw new Error(`Missing submission.json for manifest entry ${dir}: ${file}`)
      }
      const raw = readFileSync(file)
      let json: RawSubmission
      try {
        json = JSON.parse(raw.toString('utf8')) as RawSubmission
      } catch (error) {
        throw new Error(`Invalid submission JSON for ${dir} (${file}): ${error instanceof Error ? error.message : error}`)
      }

      if (json.modality === 'voice') {
        excluded.push({ dirId: dir, reason: 'voice', group })
        continue
      }
      if (/^A_EXAMPLE/.test(dir)) {
        excluded.push({ dirId: dir, reason: 'demo', group })
        continue
      }
      if (!CORE_DOMAINS.some((d) => hasCoreResult(json.results, d))) {
        excluded.push({ dirId: dir, reason: 'banking-only', group })
        continue
      }
      if (!fullCoreCoverage(json.results)) {
        const covered = CORE_DOMAINS.filter((d) => hasCoreResult(json.results, d)).join(',')
        excluded.push({ dirId: dir, reason: 'partial-core', group, detail: `core coverage: ${covered}` })
        scanEntries.push(makeEntry(dir, group, raw, json, rel))
        continue
      }
      if (group === 'legacy') {
        excluded.push({ dirId: dir, reason: 'legacy', group })
        scanEntries.push(makeEntry(dir, group, raw, json, rel))
        continue
      }
      scanEntries.push(makeEntry(dir, group, raw, json, rel))
    }
  }

  // Primary: current + standard + full three-domain coverage.
  const primaryStandard = scanEntries
    .filter((e) => e.group === 'current' && e.submissionType === 'standard' && e.overall !== null)
    .sort((a, b) => (b.overall?.pass_1 ?? -1) - (a.overall?.pass_1 ?? -1))

  if (primaryStandard.length === 0) {
    throw new Error(
      'Leaderboard: no current Standard core entries found; manifest/snapshot is incomplete or corrupt.',
    )
  }

  const dedupModels = new Set(primaryStandard.map((e) => e.displayName ?? e.dirId)).size

  return {
    catalog: CORE_CATALOG,
    auditDate,
    primaryStandard,
    scanEntries,
    excluded,
    counts: {
      primarySubmissions: primaryStandard.length,
      primaryDedupModels: dedupModels,
      primaryMissingApiModel: primaryStandard.filter((e) => e.apiModel === null).length,
      primaryNoCallableEndpoint: primaryStandard.length,
      scanCoreEntries: scanEntries.length,
      excludedTotal: excluded.length,
    },
  }
}
