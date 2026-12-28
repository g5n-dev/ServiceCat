import { createHash, randomUUID } from 'node:crypto'
import type { Generate, Generation, ModelConfig, TokenCounts } from '../models.ts'

// Head-to-head race engine for the same task across multiple providers.
//
// Scope (see docs/race-closure.md): this module owns comparison, sealed
// transcript, machine-readable scorecard and ranking only. It never creates a
// session, dispatches a business task or writes to the order ledger. Provider
// calls go through the injected Generate transport, which in production is the
// existing gateway/model-transport chain; tests may inject a deterministic
// fixture transport.

export type RaceModel = Pick<ModelConfig, 'id' | 'provider' | 'model' | 'baseUrl' | 'kind'>

export type RaceMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export type RaceExpectation = {
  /** Human-readable keywords the reply should contain. Empty = no contract check. */
  keywords?: string[]
  /** Expected intent sequence, recorded for audit only; the routing planner owns routing truth. */
  route?: string
}

export type RaceStatus = 'ok' | 'error' | 'timeout' | 'abort'

export type DimensionKey = 'contract' | 'completeness' | 'cost' | 'latency'

export type DimensionSpec = {
  key: DimensionKey
  label: string
  source: 'validator' | 'cost' | 'latency'
  weight: number
  gate: boolean
  passThreshold: number
  better: 'higher' | 'lower'
}

// Dimensions mirror the head-to-head scorecard shape used by evaluation
// platforms: validator-backed, cost and latency collectors. Weights and
// thresholds are local ServiceCat configuration; no third-party score is reused.
export const defaultDimensions: DimensionSpec[] = [
  { key: 'contract', label: '契约匹配', source: 'validator', weight: 0.5, gate: true, passThreshold: 0.6, better: 'higher' },
  { key: 'completeness', label: '完整度', source: 'validator', weight: 0.2, gate: false, passThreshold: 0.5, better: 'higher' },
  { key: 'cost', label: '成本', source: 'cost', weight: 0.15, gate: false, passThreshold: 0, better: 'lower' },
  { key: 'latency', label: '延迟', source: 'latency', weight: 0.15, gate: false, passThreshold: 0, better: 'lower' },
]

export type RaceOutcome = {
  outcomeId: string
  modelId: string
  provider: string
  model: string
  status: RaceStatus
  text: string
  error?: string
  errorKind?: RaceStatus
  startedAt: number
  finishedAt: number
  durationMs: number
  tokens: TokenCounts | null
  transcript: RaceMessage[]
  scores: Record<DimensionKey, number>
  dimensionEvidence: Record<string, unknown>
  // Immutable lineage: report + outcome + actual model identity + input hash.
  // The model dimension is recorded here instead of inside the business
  // decision log, which audits dispatched actions rather than generation
  // choices (see docs/race-closure.md, §血缘).
  lineage: {
    reportId: string
    outcomeId: string
    modelId: string
    provider: string
    model: string
    inputHash: string
    caseKey?: string
  }
}

export type RankingEntry = {
  modelId: string
  provider: string
  model: string
  status: RaceStatus
  score: number
  passed: boolean
  dimensionScores: Record<DimensionKey, number>
  durationMs: number
}

export type RaceGate = {
  // 0 pass · 1 fail · 2 warn · 3 insufficient evidence (same exit-code
  // vocabulary as a CI compare gate; our own implementation).
  code: 'pass' | 'fail' | 'warn' | 'insufficient'
  reason: string
  counts: { ok: number; error: number; timeout: number; abort: number }
  gateDimensions: string[]
}

export type RaceReport = {
  reportId: string
  createdAt: number
  caseKey?: string
  inputText: string
  system?: string
  inputHash: string
  expected: RaceExpectation
  models: { modelId: string; provider: string; model: string }[]
  outcomes: RaceOutcome[]
  ranking: RankingEntry[]
  dimensions: DimensionSpec[]
  gate: RaceGate
  sealed: true
  transport: 'live' | 'fixture' | 'sealed'
  // Whether the original run reached a configured provider (false for fixtures).
  live: boolean
  replayOf?: string
  /** Root sealed report across replay-of-replay chains. */
  originReportId?: string
  replayedAt?: number
}

export type RaceInput = {
  caseKey?: string
  system?: string
  user: string
  expected?: RaceExpectation
}

const hashInput = (input: RaceInput) =>
  createHash('sha256')
    .update(JSON.stringify({ system: input.system ?? '', user: input.user, expected: input.expected ?? {} }))
    .digest('hex')

function classifyError(error: unknown): { errorKind: RaceStatus; message: string } {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return { errorKind: 'abort', message: '调用被取消' }
    // ModelError carries an HTTP-ish status; 504 is the gateway timeout path.
    const status = (error as { status?: number }).status
    if (status === 504) return { errorKind: 'timeout', message: error.message }
    return { errorKind: 'error', message: error.message.slice(0, 300) }
  }
  return { errorKind: 'error', message: '未知模型错误' }
}

function validatorScores(text: string, expected: RaceExpectation) {
  const keywords = (expected.keywords ?? []).map((k) => k.trim()).filter(Boolean)
  const contract = keywords.length === 0 ? 1 : keywords.filter((k) => text.includes(k)).length / keywords.length
  const trimmed = text.trim()
  const completeness = !trimmed ? 0 : trimmed.length >= 8 ? 1 : 0.5
  return { contract, completeness }
}

function totalTokens(tokens: TokenCounts | null): number | null {
  if (!tokens) return null
  const total = tokens.total ?? tokens.input ?? tokens.output
  return typeof total === 'number' && total >= 0 ? total : null
}

export type RunRaceOptions = {
  models: RaceModel[]
  input: RaceInput
  transport: Generate
  dimensions?: DimensionSpec[]
  timeoutMs?: number
  clock?: () => number
  signal?: AbortSignal
  transportKind?: 'live' | 'fixture'
  reportId?: string
}

// Run one task against every selected model concurrently. One provider
// failure must never reject the batch: each outcome is isolated, and the
// scorecard records the error without touching the siblings' results.
export async function runRace(options: RunRaceOptions): Promise<RaceReport> {
  const dimensions = options.dimensions ?? defaultDimensions
  const clock = options.clock ?? Date.now
  const startedReport = clock()
  const reportId = options.reportId ?? randomUUID()
  const inputHash = hashInput(options.input)
  const expected = options.input.expected ?? {}
  const models = options.models.map((m) => ({ modelId: m.id, provider: m.provider, model: m.model }))

  const transcript = (): RaceMessage[] => [
    ...(options.input.system ? [{ role: 'system' as const, content: options.input.system }] : []),
    { role: 'user' as const, content: options.input.user },
  ]

  const settled = await Promise.all(
    options.models.map(async (model): Promise<RaceOutcome> => {
      const outcomeId = randomUUID()
      const startedAt = clock()
      let finishedAt = startedAt
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
        const combined = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])])
        let output: Generation
        try {
          output = await options.transport({
            modelId: model.id,
            messages: transcript(),
            signal: combined,
            onToken() {},
          })
        } finally {
          clearTimeout(timer)
        }
        finishedAt = clock()
        const tokens = output.usage ?? null
        const validators = validatorScores(output.text, expected)
        return {
          outcomeId,
          modelId: model.id,
          provider: model.provider,
          model: model.model,
          status: 'ok',
          text: output.text,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          tokens,
          transcript: transcript(),
          scores: { contract: validators.contract, completeness: validators.completeness, cost: 0, latency: 0 },
          dimensionEvidence: {
            matchedKeywords: (expected.keywords ?? []).filter((k) => output.text.includes(k.trim())),
            tokens: tokens ?? undefined,
          },
          lineage: {
            reportId,
            outcomeId,
            modelId: model.id,
            provider: model.provider,
            model: model.model,
            inputHash,
            ...(options.input.caseKey ? { caseKey: options.input.caseKey } : {}),
          },
        }
      } catch (error) {
        finishedAt = clock()
        const { errorKind, message } = classifyError(error)
        return {
          outcomeId,
          modelId: model.id,
          provider: model.provider,
          model: model.model,
          status: errorKind,
          text: '',
          error: message,
          errorKind,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          tokens: null,
          transcript: transcript(),
          scores: { contract: 0, completeness: 0, cost: 0, latency: 0 },
          dimensionEvidence: { excluded: true, errorKind },
          lineage: {
            reportId,
            outcomeId,
            modelId: model.id,
            provider: model.provider,
            model: model.model,
            inputHash,
            ...(options.input.caseKey ? { caseKey: options.input.caseKey } : {}),
          },
        }
      }
    }),
  )

  // Normalize cost and latency against the best successful outcome. Lower is
  // better; error outcomes keep these dimensions at zero and are excluded from
  // the validator average by the gate below.
  const ok = settled.filter((o) => o.status === 'ok')
  const bestCost = Math.min(...ok.map((o) => totalTokens(o.tokens) ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
  const bestLatency = Math.min(...ok.map((o) => o.durationMs || Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
  const clamp = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0))
  for (const outcome of settled) {
    if (outcome.status !== 'ok') continue
    const cost = totalTokens(outcome.tokens)
    const latency = outcome.durationMs || 1
    // Zero-token evidence is treated as "no cost signal" rather than a
    // divide-by-zero that would leak Infinity into the scorecard.
    outcome.scores.cost =
      cost === null || cost <= 0
        ? 0
        : bestCost === Number.POSITIVE_INFINITY
          ? 1
          : clamp(bestCost / cost)
    outcome.scores.latency =
      bestLatency === Number.POSITIVE_INFINITY ? 1 : clamp(bestLatency / latency)
    outcome.dimensionEvidence.cost = cost
    outcome.dimensionEvidence.latencyMs = outcome.durationMs
  }

  const gateDimensions = dimensions.filter((d) => d.gate).map((d) => d.key)
  const passesGate = (outcome: RaceOutcome) =>
    dimensions
      .filter((d) => d.gate)
      .every((d) => outcome.scores[d.key] >= d.passThreshold)

  const ranking: RankingEntry[] = settled
    .map((o) => {
      const weightSum = dimensions.filter((d) => o.status === 'ok' || d.source === 'validator').reduce((w, d) => w + d.weight, 0)
      const rawScore =
        weightSum === 0
          ? 0
          : dimensions.reduce((sum, d) => {
              if (o.status !== 'ok' && d.source !== 'validator') return sum
              return sum + o.scores[d.key] * d.weight
            }, 0) / weightSum
      const score = Math.round(clamp(rawScore) * 10_000) / 10_000
      return {
        modelId: o.modelId,
        provider: o.provider,
        model: o.model,
        status: o.status,
        score,
        passed: o.status === 'ok' && passesGate(o),
        dimensionScores: { ...o.scores },
        durationMs: o.durationMs,
      }
    })
    // Deterministic ordering: gate pass first, then score, then latency, then id.
    .sort((a, b) =>
      Number(b.passed) - Number(a.passed) ||
      b.score - a.score ||
      a.durationMs - b.durationMs ||
      a.modelId.localeCompare(b.modelId),
    )

  const counts = {
    ok: settled.filter((o) => o.status === 'ok').length,
    error: settled.filter((o) => o.status === 'error').length,
    timeout: settled.filter((o) => o.status === 'timeout').length,
    abort: settled.filter((o) => o.status === 'abort').length,
  }
  const gate: RaceGate =
    counts.ok === 0
      ? { code: 'insufficient', reason: '没有成功返回的模型，证据不足', counts, gateDimensions }
      : settled.every((o) => o.status !== 'ok' || passesGate(o))
        ? { code: 'pass', reason: '竞跑结果满足门禁阈值', counts, gateDimensions }
        : { code: 'fail', reason: '存在未达门禁阈值的成功结果', counts, gateDimensions }

  return {
    reportId,
    createdAt: startedReport,
    ...(options.input.caseKey ? { caseKey: options.input.caseKey } : {}),
    inputText: options.input.user,
    ...(options.input.system ? { system: options.input.system } : {}),
    inputHash,
    expected,
    models,
    outcomes: settled,
    ranking,
    dimensions,
    gate,
    sealed: true,
    transport: options.transportKind ?? 'live',
    live: options.transportKind === 'live',
  }
}

// Replay a sealed report from its stored transcript. No transport call is made
// and no business write can run: the replay only re-presents the immutable
// lineage and outcomes captured during the original run. The replay receives a
// fresh reportId so it never overwrites the sealed original; outcome lineage
// (reportId, outcomeId, inputHash) stays bound to the original report.
export function replaySealedReport(
  report: RaceReport,
  now: number = Date.now(),
  reportId: string = randomUUID(),
): RaceReport {
  if (!report.sealed) throw new Error('仅密封的竞跑报告可以回放')
  const clone = structuredClone(report)
  return {
    ...clone,
    reportId,
    replayOf: report.reportId,
    originReportId: report.originReportId ?? report.reportId,
    replayedAt: now,
    transport: 'sealed',
    // The source may have been live; this replay itself makes no provider call.
    live: false,
    gate: { ...report.gate },
  }
}

export type GateSummary = {
  exitCode: 0 | 1 | 2 | 3
  passed: boolean
  reason: string
  models: {
    modelId: string
    provider: string
    model: string
    casesOk: number
    casesTotal: number
    avgContract: number
    passed: boolean
  }[]
}

// Aggregate several per-case reports into a deterministic CI gate decision.
// Exit codes: 0 pass · 1 fail · 2 warn · 3 insufficient evidence. The order
// and averages come from stored outcome scores, never from a hand-maintained
// preference list.
export function summarizeGate(
  perCase: RaceReport[],
  baseline: { contract: number; completeness: number },
): GateSummary {
  const byModel = new Map<
    string,
    { modelId: string; provider: string; model: string; scores: number[]; casesOk: number; casesTotal: number; gateFail: boolean }
  >()
  for (const report of perCase) {
    for (const outcome of report.outcomes) {
      const row = byModel.get(outcome.modelId) ?? {
        modelId: outcome.modelId,
        provider: outcome.provider,
        model: outcome.model,
        scores: [],
        casesOk: 0,
        casesTotal: 0,
        gateFail: false,
      }
      row.casesTotal += 1
      if (outcome.status === 'ok') {
        row.casesOk += 1
        row.scores.push(outcome.scores.contract)
        if (outcome.scores.contract < baseline.contract || outcome.scores.completeness < baseline.completeness)
          row.gateFail = true
      } else {
        row.gateFail = true
      }
      byModel.set(outcome.modelId, row)
    }
  }
  const models = [...byModel.values()].map((row) => ({
    modelId: row.modelId,
    provider: row.provider,
    model: row.model,
    casesOk: row.casesOk,
    casesTotal: row.casesTotal,
    avgContract: row.scores.length
      ? Math.round((row.scores.reduce((a, b) => a + b, 0) / row.scores.length) * 10_000) / 10_000
      : 0,
    passed: !row.gateFail,
  }))
  const anyOk = models.some((m) => m.casesOk > 0)
  const allPass = models.every((m) => m.passed)
  const exitCode: GateSummary['exitCode'] = !anyOk ? 3 : allPass ? 0 : 1
  return {
    exitCode,
    passed: exitCode === 0,
    reason: !anyOk ? '证据不足' : allPass ? '离线竞跑门禁通过' : '存在未达基线的模型',
    models,
  }
}
