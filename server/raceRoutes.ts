import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Generate, ModelConfig } from '../models.ts'
import type { State } from '../shared.ts'
import type { BadCase, RaceCaseSource } from '../badcases.ts'
import type { Evaluation } from '../routing.ts'
import { replaySealedReport, runRace, summarizeGate, type RaceModel, type RaceReport } from './race.ts'
import { fixtureTransport, gateDataset, type FixtureScript } from './raceFixtures.ts'
import {
  createMemoryRaceStore,
  createSqliteRaceStore,
  RACE_SCHEMA_VERSION,
  type RaceEnvelope,
  type RaceRerunRef,
  type RaceReportStore,
} from './raceStore.ts'

const body = z.strictObject({
  text: z.string().trim().min(1).max(12000),
  system: z.string().trim().max(12000).optional(),
  expected: z
    .strictObject({
      keywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
      route: z.string().trim().max(120).optional(),
    })
    .optional(),
  modelIds: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  mode: z.enum(['offline', 'live']).optional(),
  caseKey: z.string().trim().max(80).optional(),
  scripts: z.record(z.string(), z.any()).optional(),
})

const gateBody = z.strictObject({
  modelIds: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  baseline: z
    .strictObject({ contract: z.number().min(0).max(1), completeness: z.number().min(0).max(1) })
    .optional(),
  scripts: z.record(z.string(), z.any()).optional(),
})

type RaceDeps = {
  state: State
  generate: Generate
  emit: (type: string, sessionId: string, data: Record<string, unknown>) => void
  commitConfig: (stage: () => void) => void
  /** dataDir opens the durable race.sqlite store. Omit for a process-only projection. */
  dataDir?: string
}

function chatModels(state: State, ids?: string[]): ModelConfig[] {
  const all = state.models.filter((m) => m.kind === 'chat')
  if (!ids?.length) return all.filter((m) => m.active)
  return all.filter((m) => ids.includes(m.id))
}

function toRaceModel(config: ModelConfig): RaceModel {
  return { id: config.id, provider: config.provider, model: config.model, baseUrl: config.baseUrl, kind: config.kind }
}

// Map a failed outcome to the closest existing badcase cause.
function causeFor(outcome: { status: string }): BadCase['cause'] {
  if (outcome.status === 'error') return 'action'
  if (outcome.status === 'timeout' || outcome.status === 'abort') return 'other'
  return 'answer'
}

function envelopeFor(report: RaceReport, replayOf: string | null, rerunOf: RaceRerunRef | null): RaceEnvelope {
  return {
    schemaVersion: RACE_SCHEMA_VERSION,
    reportId: report.reportId,
    createdAt: report.createdAt,
    replayOf,
    rerunOf,
    report,
  }
}

// Surface the sealed report plus its durable projection metadata. The original
// RaceReport body is left untouched; replay/rerun association lives in the
// envelope so an immutable original report is never re-annotated in place.
function present(envelope: RaceEnvelope) {
  return {
    ...envelope.report,
    schemaVersion: envelope.schemaVersion,
    replayOf: envelope.replayOf ?? undefined,
    rerunOf: envelope.rerunOf ?? undefined,
    persisted: true,
  }
}

export function createRaceRoutes(deps: RaceDeps) {
  const { state, generate, emit, commitConfig } = deps
  const store: RaceReportStore = deps.dataDir ? createSqliteRaceStore(deps.dataDir) : createMemoryRaceStore()

  async function runOne(
    input: Parameters<typeof runRace>[0]['input'],
    models: RaceModel[],
    mode: 'offline' | 'live',
    scripts?: Record<string, FixtureScript>,
    operator = '',
  ) {
    const transport = mode === 'offline' ? fixtureTransport(scripts) : generate
    const report = await runRace({
      models,
      input,
      transport,
      transportKind: mode === 'live' ? 'live' : 'fixture',
      signal: AbortSignal.timeout(60_000),
    })
    store.put(envelopeFor(report, null, null))
    emit('race.run.started', '', {
      reportId: report.reportId,
      inputHash: report.inputHash,
      caseKey: input.caseKey,
      modelIds: report.models.map((m) => m.modelId),
      transport: report.transport,
      ...(operator ? { operator } : {}),
    })
    for (const outcome of report.outcomes) {
      emit(outcome.status === 'ok' ? 'race.outcome.ok' : 'race.outcome.error', '', {
        ...outcome.lineage,
        status: outcome.status,
        error: outcome.error,
        durationMs: outcome.durationMs,
        scores: outcome.scores,
      })
    }
    emit('race.completed', '', {
      reportId: report.reportId,
      gate: report.gate.code,
      ranking: report.ranking.map((r) => ({ modelId: r.modelId, score: r.score, passed: r.passed })),
    })
    return report
  }

  const router = Router()

  router.post('/run', async (req, res) => {
    const input = body.parse(req.body)
    const models = chatModels(state, input.modelIds).map(toRaceModel)
    if (!models.length) return res.status(409).json({ error: '没有可用的对话模型，请先在模型接入中配置' })
    const mode = input.mode ?? 'offline'
    const report = await runOne(
      { caseKey: input.caseKey, system: input.system, user: input.text, expected: input.expected },
      models,
      mode,
      input.scripts as Record<string, FixtureScript> | undefined,
      res.locals.user?.name,
    )
    res.json(present(envelopeFor(report, null, null)))
  })

  router.get('/reports', (_req, res) => {
    const rows = store.list()
    const corrupt = rows.filter((row) => row.kind === 'corrupt')
    if (corrupt.length) {
      const reasons = [...new Set(corrupt.map((row) => row.kind === 'corrupt' ? row.reason : ''))]
      return res.status(500).json({
        error: '竞跑报告历史包含损坏或版本不支持的记录',
        reason: reasons[0],
        corruptReports: corrupt.map((row) => row.kind === 'corrupt' ? row.reportId : ''),
      })
    }
    res.json(rows.map((row) => row.kind === 'ok' ? present(row.envelope) : null).filter(Boolean))
  })

  router.get('/reports/:id', (req, res) => {
    const found = store.get(req.params.id)
    if (found.kind === 'missing') return res.status(404).json({ error: '竞跑报告不存在' })
    if (found.kind === 'corrupt') return res.status(500).json({ error: '竞跑报告已损坏或版本不支持', reason: found.reason })
    res.json(present(found.envelope))
  })

  // Replay from the sealed transcript only. No transport call, no session or
  // task is created; the replay carries a fresh reportId and keeps the original
  // outcome lineage untouched.
  router.post('/replay/:id', (req, res) => {
    const original = store.get(req.params.id)
    if (original.kind === 'missing') return res.status(404).json({ error: '竞跑报告不存在' })
    if (original.kind === 'corrupt') return res.status(500).json({ error: '竞跑报告已损坏或版本不支持', reason: original.reason })
    const replay = replaySealedReport(original.envelope.report)
    store.put(envelopeFor(replay, original.envelope.report.reportId, null))
    emit('race.replayed', '', {
      replayOf: original.envelope.report.reportId,
      reportId: replay.reportId,
      inputHash: original.envelope.report.inputHash,
      outcomes: original.envelope.report.outcomes.map((o) => o.lineage),
    })
    res.json(present(envelopeFor(replay, original.envelope.report.reportId, null)))
  })

  // Readable association graph: original report/outcome -> badcase/evaluation ->
  // persisted fresh rerun report. Works after a restart because the link lives
  // in the durable store, not only in the in-memory projection.
  router.get('/reports/:id/links', (req, res) => {
    const id = req.params.id
    const links = store.regressions().filter((r) => r.originReportId === id || r.rerunReportId === id)
    res.json(
      links.map((r) => ({
        badcaseId: r.badcaseId,
        originReportId: r.originReportId,
        originOutcomeId: r.originOutcomeId,
        originModelId: r.originModelId,
        evaluationId: r.evaluationId,
        rerunReportId: r.rerunReportId,
        passed: r.passed,
        rerunAvailable: store.get(r.rerunReportId).kind === 'ok',
      })),
    )
  })

  // Promote one outcome to a persisted badcase regression, then actually
  // re-run the same task through the same model and persist the fresh result.
  // The race lineage is stored on the case and the formal evaluation row.
  router.post('/reports/:id/outcomes/:outcomeId/regression', async (req, res) => {
    const found = store.get(req.params.id)
    if (found.kind === 'missing') return res.status(404).json({ error: '竞跑报告不存在' })
    if (found.kind === 'corrupt') return res.status(500).json({ error: '竞跑报告已损坏或版本不支持', reason: found.reason })
    const report = found.envelope.report
    const outcome = report.outcomes.find((o) => o.outcomeId === req.params.outcomeId)
    if (!outcome) return res.status(404).json({ error: '竞跑结果不存在' })
    const agent = state.agents.find((a) => a.enabled)
    if (!agent) return res.status(409).json({ error: '请先配置可用智能体' })

    const knownRoutes = new Set(state.rules.map((rule) => rule.type))
    const route = report.expected.route?.trim()
    const expected = route && knownRoutes.has(route) ? route : 'unknown'

    const existing = (state.badCases ?? []).find(
      (c) => c.race?.reportId === report.reportId && c.race?.outcomeId === outcome.outcomeId,
    )
    const lineage: RaceCaseSource = {
      reportId: report.reportId,
      outcomeId: outcome.outcomeId,
      modelId: outcome.modelId,
      provider: outcome.provider,
      model: outcome.model,
      inputHash: report.inputHash,
      ...(report.caseKey ? { caseKey: report.caseKey } : {}),
    }

    // Re-run the same task through the same model. Offline reports always use
    // the fixture; live reports reuse the configured provider through gateway.
    const single = await runRace({
      models: [{ id: outcome.modelId, provider: outcome.provider as ModelConfig['provider'], model: outcome.model, baseUrl: '', kind: 'chat' }],
      input: { caseKey: report.caseKey, system: report.system, user: report.inputText, expected: report.expected },
      transport: report.live ? generate : fixtureTransport(),
      transportKind: report.live ? 'live' : 'fixture',
    })
    const rerun = single.outcomes[0]
    // Persist the fresh rerun report; it is bound to the sealed original outcome.
    store.put(envelopeFor(single, null, { reportId: report.reportId, outcomeId: outcome.outcomeId }))
    const passed = rerun.status === 'ok' && rerun.scores.contract >= 0.6
    const now = Date.now()
    const actor = res.locals.user?.name || 'operator'
    const item: BadCase = existing
      ? { ...existing }
      : {
          id: randomUUID(),
          agentId: agent.id,
          text: report.inputText,
          expected,
          observed: outcome.text || outcome.status,
          cause: causeFor(outcome),
          owner: actor,
          outcome: outcome.error ?? outcome.status,
          notes: `来自竞跑 ${report.reportId.slice(0, 8)} · ${outcome.provider} · ${outcome.model}`,
          status: passed ? 'review' : 'open',
          race: lineage,
          createdAt: now,
          updatedAt: now - 1,
          createdBy: actor,
          updatedBy: actor,
        }
    item.observed = outcome.text || outcome.status
    item.actual = rerun.text
    item.passed = passed
    item.at = now
    item.status = passed ? 'review' : 'open'
    item.rerunReportId = single.reportId

    const evaluation: Evaluation = {
      id: 'race-' + outcome.outcomeId,
      text: report.inputText,
      expected,
      agentId: agent.id,
      origin: { kind: 'race', reportId: report.reportId, outcomeId: outcome.outcomeId, modelId: outcome.modelId },
      actual: rerun.text,
      passed,
      at: now,
    }

    commitConfig(() => {
      state.badCases = existing
        ? (state.badCases ?? []).map((c) => (c.id === item.id ? item : c))
        : [item, ...(state.badCases ?? [])]
      state.evaluations = [evaluation, ...state.evaluations.filter((e) => e.id !== evaluation.id)]
      // One link per badcase: repeated promotion updates the rerun reference
      // rather than creating ambiguous duplicate rows.
      store.putRegression({
        badcaseId: item.id,
        originReportId: report.reportId,
        originOutcomeId: outcome.outcomeId,
        originModelId: outcome.modelId,
        evaluationId: evaluation.id,
        rerunReportId: single.reportId,
        passed,
        createdAt: now,
      })
      emit('config.badcase.created', '', {
        key: item.id,
        operator: actor,
        status: item.status,
        cause: item.cause,
        passed: item.passed,
      })
      emit('race.regression.promoted', '', {
        race: lineage,
        passed,
        rerunStatus: rerun.status,
        rerunContract: rerun.scores.contract,
        rerunReportId: single.reportId,
      })
    })

    res.json({
      badcase: item,
      evaluation,
      rerun,
      rerunReportId: single.reportId,
      link: '#quality/' + item.id + '?tab=cases',
    })
  })

  // Deterministic offline gate over the built-in dataset. The live gateway is
  // never contacted here; fixture scripts decide success/failure.
  router.post('/gate', async (req, res) => {
    const input = gateBody.parse(req.body)
    const models = chatModels(state, input.modelIds).map(toRaceModel)
    const baseline = input.baseline ?? { contract: 0.6, completeness: 0.5 }
    if (!models.length) {
      return res.json({ exitCode: 3, passed: false, reason: '没有可用模型，证据不足', perCase: [], models: [] })
    }
    const perCase: RaceReport[] = []
    for (const item of gateDataset) {
      perCase.push(
        await runOne(item, models, 'offline', input.scripts as Record<string, FixtureScript> | undefined, res.locals.user?.name),
      )
    }
    const summary = summarizeGate(perCase, baseline)
    emit('race.gate.decision', '', {
      runId: randomUUID(),
      exitCode: summary.exitCode,
      models: summary.models,
      baseline,
      cases: perCase.length,
    })
    res.json({ ...summary, perCase: perCase.map((r) => present(envelopeFor(r, null, null))) })
  })

  return { router, close() { store.close() } }
}
