import { createHash, randomUUID } from 'node:crypto'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { buildTurns, type Turn } from '../turns.ts'
import { sequenceSeparator } from '../routing.ts'
import {
  defaultAutomation,
  type AutomationConfig,
  type AutomationRun,
  type AutomationState,
  type InspectionPreview,
  type InspectionRule,
} from '../qualityConfig.ts'
import type { BadCase } from '../badcases.ts'
import type { Comparison } from '../quality.ts'
import type { State } from '../shared.ts'
import type { Match } from '../knowledge.ts'
import type { openStore } from './store.ts'
import { parsePolicy } from './config.ts'
import { buildExperiment } from './quality.ts'

const pct = z.number().min(0).max(100)
const options = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.int().min(1).max(1440),
    inspect: z.boolean(),
    sampleRate: z.number().min(1).max(100),
    lookbackHours: z.int().min(1).max(720),
    rules: z
      .array(z.enum(['unmatched', 'blocked', 'failure', 'slow', 'lowConfidence', 'interrupted']))
      .max(6),
    latencyMs: z.int().min(1).max(120000),
    confidence: pct,
    autoCollect: z.boolean(),
    retest: z.boolean(),
    reportId: z
      .string()
      .trim()
      .max(128)
      .optional()
      .transform((id) => id || undefined),
    thresholds: z
      .object({
        minPassRate: pct.nullable(),
        maxRegressions: z.int().min(0).max(100000).nullable(),
        maxBlockedRate: pct.nullable(),
        maxApprovalRate: pct.nullable(),
        maxCallsPerCase: z.number().min(0).max(1000).nullable(),
        minSamples: z.int().min(1).max(100000).nullable(),
      })
      .strict(),
  })
  .strict()
  .refine((c) => (!c.inspect || c.rules.length > 0) && new Set(c.rules).size === c.rules.length, {
    path: ['rules'],
  })
const trigger = z.object({ revision: z.int().nonnegative() }).strict()
const saveInput = trigger.extend({ config: options })
const previewInput = z.object({ config: options }).strict()
const maxDetails = 20
const maxCases = 100

function matches(turn: Turn, config: AutomationConfig) {
  const reason = (rule: InspectionRule) => {
    switch (rule) {
      case 'unmatched':
        return turn.intents.some((i) => i.type === 'unknown' || i.status === 'unknown')
      case 'blocked':
        return turn.intents.some((i) => i.status === 'blocked')
      case 'failure':
        return (
          turn.jobs.some((t) => t.status === 'failed' || t.status === 'uncertain') ||
          turn.intents.some((i) => i.status === 'failed') ||
          turn.events.some((e) => e.type.endsWith('.failed'))
        )
      case 'slow': {
        // An approval receipt long after the reply is not response latency.
        const reply = turn.responses.find((m) => m.role === 'assistant' || m.role === 'operator')
        const ms = turn.latency ?? (reply ? reply.createdAt - turn.input.createdAt : undefined)
        return ms !== undefined && ms > config.latencyMs
      }
      case 'lowConfidence':
        return turn.intents.some((i) => i.confidence < config.confidence / 100)
      case 'interrupted':
        return turn.events.some(
          (e) => (e.type === 'runtime.interrupted' || e.type === 'runtime.recovered') && e.data.generation,
        )
    }
  }
  return config.rules.filter(reason)
}

function sample(turns: Turn[], rate: number) {
  if (rate === 100) return turns
  // Select an exact, stable-sized cohort so a read-only preview and the next
  // run over unchanged inputs inspect identical turns without favouring recency.
  const ranked = turns.map((t, index) => ({
    index,
    score: createHash('sha256')
      .update(t.session.id + '/' + t.input.id)
      .digest()
      .readUInt32BE(),
  }))
  const chosen = ranked.sort((a, b) => a.score - b.score).slice(0, Math.ceil((turns.length * rate) / 100))
  return chosen.sort((a, b) => a.index - b.index).map(({ index }) => turns[index])
}

function flag(turn: Turn, reasons: InspectionRule[], operator: string, at: number): BadCase {
  return {
    id: randomUUID(),
    sessionId: turn.session.id,
    messageId: turn.input.id,
    agentId: turn.session.agentId,
    text: turn.input.text.trim(),
    observed: turn.intents.map((i) => i.type).join(sequenceSeparator) || 'unknown',
    // The observed label is not a ground truth. Only a person can supply it.
    expected: '',
    autoReasons: reasons,
    cause: reasons.includes('failure')
      ? 'action'
      : reasons.some((r) => r === 'unmatched' || r === 'lowConfidence' || r === 'blocked')
        ? 'intent'
        : 'answer',
    owner: '',
    outcome: '',
    notes: '',
    status: 'open',
    createdAt: at,
    updatedAt: at,
    createdBy: operator,
    updatedBy: operator,
  }
}

function inspect(state: State, config: AutomationConfig, at: number, operator?: string) {
  const preview: InspectionPreview = { eligible: 0, sampled: 0, matched: 0, hits: [] }
  const cases: BadCase[] = []
  if (!config.inspect) return { preview, cases }
  const since = at - config.lookbackHours * 3600000
  // Avoid allocating turn, intent and response indexes for archived sessions
  // outside the scan window. Retain full matching sessions for trace links.
  const sessions = state.sessions.filter(
    (s) =>
      !s.demo &&
      !s.simulation?.sandbox &&
      s.messages.some((m) => m.role === 'user' && m.createdAt >= since && m.createdAt <= at),
  )
  if (!sessions.length) return { preview, cases }
  const turns = buildTurns({ ...state, sessions }).filter(
    (turn) =>
      !turn.review &&
      !turn.issue &&
      turn.input.text.trim() &&
      turn.input.createdAt >= since &&
      turn.input.createdAt <= at &&
      turn.session.pendingReply?.turnId !== turn.input.id &&
      !turn.responses.some((m) => m.streaming),
  )
  preview.eligible = turns.length
  const selected = sample(turns, config.sampleRate)
  preview.sampled = selected.length
  for (const turn of selected) {
    const reasons = matches(turn, config)
    if (!reasons.length) continue
    preview.matched++
    let caseId: string | undefined
    if (operator && config.autoCollect && cases.length < maxCases) {
      const item = flag(turn, reasons, operator, at)
      cases.push(item)
      caseId = item.id
    }
    if (preview.hits.length < maxDetails)
      preview.hits.push({
        sessionId: turn.session.id,
        messageId: turn.input.id,
        text: Array.from(turn.input.text).slice(0, 160).join(''),
        reasons,
        caseId,
      })
  }
  return { preview, cases }
}

export function qualityAutomation(store: ReturnType<typeof openStore>, search?: (text: string) => Match[]) {
  const router = Router()
  const { state } = store
  const read = (): AutomationState =>
    state.qualityAutomation ?? { config: structuredClone(defaultAutomation), revision: 0, runs: [] }
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const nextTime = (config: AutomationConfig) =>
    config.enabled ? Date.now() + config.intervalMinutes * 60000 : undefined

  // One timer per open workspace. Collapse missed intervals into one run,
  // and never dispatch callbacks left behind by a save, manual run or close.
  function arm(retry = false) {
    clearTimeout(timer)
    const scheduled = state.qualityAutomation
    if (closed || !scheduled?.config.enabled) return
    const delay = retry ? 60000 : Math.max(0, (scheduled.nextAt ?? Date.now()) - Date.now())
    timer = setTimeout(() => {
      if (closed || scheduled !== state.qualityAutomation) return
      if (scheduled.nextAt && scheduled.nextAt > Date.now()) return arm()
      try {
        execute(scheduled, 'scheduled', '系统')
      } catch {
        // A failed SQLite commit must not terminate the process or spin on
        // an overdue timer. Keep the prior schedule until storage recovers.
        arm(true)
      }
    }, delay).unref()
  }

  function commit(next: AutomationState, cases: BadCase[] = [], run?: AutomationRun, report?: Comparison) {
    const previous = state.qualityAutomation
    const original = state.badCases
    try {
      store.commitExperiment(() => {
        state.qualityAutomation = next
        if (cases.length) state.badCases = [...cases, ...(original || [])]
        store.emit(run ? 'config.automation.ran' : 'config.automation.saved', '', {
          revision: next.revision,
          operator: run?.operator || next.updatedBy,
          enabled: next.config.enabled,
          ...(run && {
            id: run.id,
            source: run.source,
            matched: run.matched,
            collected: run.collected,
            reportId: run.reportId,
            error: run.error,
          }),
        })
        if (report) store.saveExperiment(report)
        else store.save()
      })
    } catch (error) {
      state.qualityAutomation = previous
      state.badCases = original
      throw error
    }
    arm()
    return next
  }

  function execute(current: AutomationState, source: AutomationRun['source'], operator: string) {
    const { config } = current
    const at = Date.now()
    const run: AutomationRun = {
      id: randomUUID(),
      at,
      source,
      operator,
      config: structuredClone(config),
      eligible: 0,
      sampled: 0,
      matched: 0,
      hits: [],
      collected: 0,
    }
    let cases: BadCase[] = []
    let report: Comparison | undefined
    const errors: string[] = []
    if (config.inspect) {
      try {
        const scan = inspect(state, config, at, operator)
        cases = scan.cases
        Object.assign(run, scan.preview, { collected: cases.length })
      } catch {
        errors.push('自动质检失败，请检查会话数据')
      }
    }
    if (config.retest) {
      try {
        if (config.reportId && !current.candidate) throw new Error('候选策略缺失')
        const policy = parsePolicy(state, current.candidate ?? state.policy)
        report = buildExperiment(
          store,
          { policy, operator, source, name: current.name, parentId: config.reportId },
          search,
        )
        // The new cases are still staged until the atomic commit. Count them
        // as unlabelled without feeding observations into the scoring set.
        report.excluded = (report.excluded ?? 0) + cases.length
        run.reportId = report.id
      } catch {
        errors.push('自动复测失败，请核对候选策略和测试用例')
      }
    }
    if (errors.length) run.error = errors.join('。')
    return commit(
      { ...current, nextAt: nextTime(config), runs: [run, ...current.runs].slice(0, 20) },
      cases,
      run,
      report,
    )
  }

  function check(revision: number, res: Response) {
    const current = read()
    if (revision === current.revision) return current
    res.status(409).json({ error: '自动化配置已更新，请重新加载后再试' })
  }

  router.get('/', (_req, res) => res.json(read()))
  router.post('/', (req, res) => {
    const { config, revision } = saveInput.parse(req.body)
    const current = check(revision, res)
    if (!current) return
    if (config.enabled && !config.inspect && !config.retest) throw new Error('请至少开启质检或复测')
    const next: AutomationState = {
      config,
      revision: revision + 1,
      updatedBy: res.locals.user.name,
      nextAt: nextTime(config),
      runs: current.runs,
    }
    if (config.reportId) {
      const report =
        current.config.reportId === config.reportId && current.candidate
          ? current
          : store.getExperimentSummary(config.reportId)
      if (!report?.candidate) throw new Error('指定的评测报告不存在，请重新选择')
      next.candidate = structuredClone(report.candidate)
      next.name = report.name
    }
    res.json(commit(next))
  })
  router.post('/preview', (req, res) => {
    const { config } = previewInput.parse(req.body)
    res.json(inspect(state, config, Date.now()).preview)
  })
  router.post('/run', (req, res) => {
    const current = check(trigger.parse(req.body).revision, res)
    if (!current) return
    if (!current.config.inspect && !current.config.retest) throw new Error('请至少开启质检或复测')
    res.json(execute(current, 'manual', res.locals.user.name))
  })
  arm()
  return {
    router,
    close() {
      closed = true
      clearTimeout(timer)
    },
  }
}
