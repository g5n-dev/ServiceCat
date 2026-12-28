import { routeResult } from '../routing.ts'
import { coveredCases } from '../badcases.ts'
import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { State, Policy, Agent } from '../shared.ts'
import { defaultThresholds, type MetricCheck, type Thresholds } from '../qualityConfig.ts'
import {
  phraseDefaults,
  phraseVariables,
  type Comparison,
  type ComparisonRow,
  type PolicyOutcome,
  type PolicyStats,
  type PromptContent,
  type Scene,
} from '../quality.ts'
import { canPreviewWaitingOrder, localRead } from './turnPrefetch.ts'
import { effectivePolicy } from './intent.ts'
import { prepareEvaluations } from './evaluationContext.ts'
import { gated, releaseRoutes } from './release.ts'
import type { openStore } from './store.ts'
import { generationFields, type Generate } from '../models.ts'
import { digest, promptProfile, responseText, systemPrompt, updateProfile } from './phrases.ts'

type Search = (text: string) => import('../knowledge.ts').Match[]
type Store = ReturnType<typeof openStore>
type ExperimentOptions = {
  policy: Policy
  source: 'manual' | 'scheduled'
  operator: string
  name?: string
  parentId?: string
  abPercent?: number
}
const experimentInput = z
  .object({
    policy: z.unknown(),
    name: z.string().trim().max(80).optional(),
    parentId: z.uuid().optional(),
    abPercent: z.int().min(10).max(90).optional(),
  })
  .strict()
const reviewInput = z
  .object({
    sessionId: z.string().min(1).max(128),
    messageId: z.string().min(1).max(128),
    action: z.enum(['pass', 'undo']),
    expectedAt: z.number().int().positive().nullable(),
  })
  .strict()
const scenes = Object.keys(phraseDefaults) as Scene[]
const phrases = z.record(z.enum(scenes), z.string().trim().min(1).max(600)).superRefine((data, ctx) => {
  for (const key of scenes) {
    const phrase = data[key]
    const rest = phrase.replace(/\{(\w+)\}/g, (match, v) => (phraseVariables[key].includes(v) ? '' : match))
    if (/[{}]/.test(rest)) ctx.addIssue({ code: 'custom', path: [key], message: '无效话术变量' })
    if (phraseVariables[key].includes('reason') && !phrase.includes('{reason}'))
      ctx.addIssue({ code: 'custom', path: [key], message: '请保留原因变量' })
  }
})
const draft = z.object({ prompt: z.string().trim().min(1).max(50000), phrases })
const saveInput = draft.extend({ revision: z.string().min(1), note: z.string().trim().max(200).default('') })
const previewInput = draft.extend({
  scene: z.enum(scenes),
  model: z.boolean(),
  text: z.string().trim().max(4000).default(''),
})
function metricChecks(thresholds: Thresholds, next: PolicyStats, total: number, regressed: number) {
  const values: Record<keyof Thresholds, number | null> = {
    minPassRate: total ? (next.passed * 100) / total : null,
    maxRegressions: total ? regressed : null,
    maxBlockedRate: total ? (next.blocked * 100) / total : null,
    maxApprovalRate: total ? (next.approval * 100) / total : null,
    maxCallsPerCase: total ? next.calls / total : null,
    minSamples: total,
  }
  const checks: MetricCheck[] = []
  for (const key of Object.keys(values) as (keyof Thresholds)[]) {
    const limit = thresholds[key]
    if (limit == null) continue
    const actual = values[key]
    const passed = actual !== null && (key.startsWith('min') ? actual >= limit : actual <= limit)
    checks.push({ key, limit, actual, passed })
  }
  return checks
}
function compare(state: State, policy: Policy, search?: Search) {
  const proposed = { ...state, policy }
  const cases = state.badCases || []
  const linked = coveredCases(state)
  const all = [
    ...state.evaluations
      .filter((e) => !linked.has(e.id))
      .map((e) => ({ ...e, source: 'evaluation' as const })),
    ...cases.map((c) => ({ ...c, source: 'badcase' as const })),
  ]
  const prepare = prepareEvaluations(state, search)
  const samples = all
    .filter((sample) => sample.expected.trim())
    .map((sample) => ({
      ...sample,
      context: prepare(sample),
    }))
  const excluded = all.length - samples.length
  // Global checks still cover every agent, including those that fall back
  // to defaults when narrowing the policy to one agent.
  const scopeSamples = policy.agentId
    ? samples.filter((sample) => sample.agentId === policy.agentId).length
    : samples.length
  const baselineRevision = state.policyRevision ?? 0
  const agentNames = new Map(state.agents.map((agent) => [agent.id, agent.name]))
  // Retests and edits to assignment or notes do not change the evaluation set.
  const sampleVersion = digest(
    samples
      .map(({ source, id, agentId, text, expected, context }) => {
        const version = context.version
        return [source, id, agentId, text, expected, ...(version ? [version] : [])]
      })
      .sort(([a, i], [b, j]) => a.localeCompare(b) || i.localeCompare(j)),
  ).slice(0, 12)
  const stats = (): PolicyStats => ({ passed: 0, blocked: 0, approval: 0, calls: 0, predictions: 0 })
  const live = stats(),
    next = stats()
  function evaluate(ctx: State, sample: (typeof samples)[number], total: PolicyStats): PolicyOutcome {
    const { expected, agentId } = sample
    const plans = sample.context.plan(ctx)
    const intent = plans[0].intent
    const blocked = plans.some((p) => p.intent.status === 'blocked')
    const steps = plans.flatMap((p) => p.steps)
    const calls = plans.flatMap((p) => p.calls)
    const approval = calls.some((c) => c.approval)
    const { passed, actual } = routeResult(
      plans.map((p) => p.intent),
      expected,
    )
    if (passed) total.passed++
    if (blocked) total.blocked++
    if (approval) total.approval++
    total.calls += calls.length
    const policy = effectivePolicy(ctx, agentId)
    if (
      plans.some((plan) => localRead(ctx, policy, plan)) ||
      canPreviewWaitingOrder(ctx, policy, plans, sample.text)
    )
      total.predictions++
    return {
      actual,
      status: intent.status,
      passed,
      blocked,
      confidence: intent.confidence,
      approval,
      calls: calls.map((c) => c.id),
      steps,
      reason: plans.find((p) => p.intent.status === 'blocked')?.intent.reason || intent.reason,
    }
  }
  const rows: ComparisonRow[] = samples.map((s) => {
    const a = evaluate(state, s, live),
      b = evaluate(proposed, s, next)
    const { id, source, agentId, expected, text } = s
    return {
      id,
      source,
      agentId,
      agentName: agentNames.get(agentId),
      sessionId: s.source === 'badcase' ? s.sessionId : s.context.sessionId,
      messageId: s.source === 'badcase' ? s.messageId : s.context.messageId,
      expected,
      text,
      live: a,
      candidate: b,
      change:
        a.passed && !b.passed
          ? 'regressed'
          : !a.passed && b.passed
            ? 'improved'
            : JSON.stringify(a) !== JSON.stringify(b)
              ? 'changed'
              : 'same',
    }
  })
  const improved = rows.filter((r) => r.change === 'improved').length
  const regressed = rows.filter((r) => r.change === 'regressed').length
  const changed = rows.filter((r) => r.change === 'changed').length
  const thresholds = { ...(state.qualityAutomation?.config.thresholds ?? defaultThresholds) }
  const checks = metricChecks(thresholds, next, rows.length, regressed)
  // Preserve legacy fingerprints until a tool uses a connector. Check routing
  // and credential changes even if the same intent still matches every sample.
  const bound = new Set(state.capabilities.map((c) => c.connectionId))
  const connections = (state.connections ?? [])
    .filter((c) => bound.has(c.id))
    .map(({ id, kind, url, enabled, auth, username, header, secret }) => [
      id,
      kind,
      url,
      enabled,
      auth,
      username,
      header,
      secret && digest(secret),
    ])
  const fingerprint = digest([
    state.policy,
    policy,
    rows,
    live,
    next,
    checks,
    state.rules,
    state.flows,
    state.agents,
    state.capabilities.map(({ secret, ...c }) => c),
    ...connections,
    // A different prefix can produce the same label while referring to a
    // different order. Keep the prefix private and invalidate the old gate.
    ...(samples.some((s) => s.context.messageId)
      ? [{ sampleVersion, interruption: state.interruption }]
      : []),
    // Keep pre-revision reports valid only until the first real policy change.
    ...(baselineRevision ? [{ baselineRevision }] : []),
  ])
  return {
    baselineRevision,
    workspaceVersion: state.workspaceHistory?.[0]?.seq ?? 0,
    scopeSamples,
    baseline: { ...state.policy },
    candidate: { ...policy },
    sampleVersion,
    excluded,
    thresholds,
    checks,
    live,
    next,
    rows,
    total: rows.length,
    improved,
    regressed,
    changed,
    fingerprint,
  }
}

// Assign whole units without using row order, expected answers, outcomes or report IDs.
// Only the assignment is persisted, never an extra copy of the sample.
function assignArms(rows: ComparisonRow[], percent: number): NonNullable<Comparison['ab']> {
  const algorithm = 'group-v1'
  const keys = rows.map(({ sessionId, agentId, text }) =>
    sessionId
      ? digest([algorithm, 'session', sessionId])
      : digest([
          algorithm,
          'text',
          agentId,
          text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' '),
        ]),
  )
  const units = [...new Set(keys)].sort()
  if (units.length < 2) throw new Error('A/B 实验至少需要两个独立样本单元')
  const unitsB = Math.max(1, Math.min(units.length - 1, Math.round((units.length * percent) / 100)))
  const candidate = new Set(units.slice(0, unitsB))
  rows.forEach((row, i) => {
    row.arm = candidate.has(keys[i]) ? 'B' : 'A'
  })
  return { percent, unitsA: units.length - unitsB, unitsB, algorithm }
}

export function buildExperiment(store: Store, options: ExperimentOptions, search?: Search): Comparison {
  const { policy, source, operator, name, parentId, abPercent } = options
  const live = store.state.policy
  if (
    abPercent !== undefined &&
    isDeepStrictEqual({ ...policy, agentId: policy.agentId || '' }, { ...live, agentId: live.agentId || '' })
  )
    throw new Error('A/B 实验的候选策略与线上策略相同')
  // Gate checks and the fingerprint always use both policies on all rows.
  const comparison = compare(store.state, policy, search)
  return {
    ...comparison,
    ...(abPercent !== undefined && { ab: assignArms(comparison.rows, abPercent) }),
    id: randomUUID(),
    at: Date.now(),
    source,
    operator,
    name: name?.trim() || undefined,
    parentId,
  }
}
export function runExperiment(store: Store, options: ExperimentOptions, search?: Search): Comparison {
  const report = buildExperiment(store, options, search)
  store.saveExperiment(report)
  return report
}

export function qualityRoutes(
  store: Store,
  parsePolicy: (x: unknown) => Policy,
  generate: Generate,
  search?: Search,
) {
  const router = Router()
  const { state, save, emit } = store
  router.use(
    '/release',
    releaseRoutes(store, (candidate) => compare(state, candidate, search)),
  )
  let reviewClock = 0
  router.post('/review', (req, res) => {
    const { sessionId, messageId, action, expectedAt } = reviewInput.parse(req.body)
    const session = store.getSession(sessionId)
    const message = session?.messages.find((m) => m.id === messageId)
    if (
      !session ||
      message?.role !== 'user' ||
      (message.inherited && action === 'pass') ||
      (!message.text.trim() && !message.attachments?.length)
    ) {
      res.status(404).json({ error: '找不到该轮客户消息' })
      return
    }
    const issue = state.badCases?.find((c) => c.sessionId === sessionId && c.messageId === messageId)
    if (action === 'pass' && issue) {
      res.status(409).json({ error: '该轮已收录为问题案例', id: issue.id })
      return
    }
    const current = session.turnReviews?.[messageId] ?? null
    if (expectedAt !== (current?.at ?? null)) {
      res.status(409).json({ error: '该轮复核结果已更新，请重试', review: current })
      return
    }
    if ((action === 'pass') === !!current) {
      res.json({ review: current })
      return
    }
    // Do not reuse a revision if undo and another pass share a millisecond.
    reviewClock = Math.max(Date.now(), reviewClock + 1, (current?.at || 0) + 1)
    const review = action === 'pass' ? { at: reviewClock, by: res.locals.user.name } : null
    store.saveReview(session, messageId, review)
    res.json({ review })
  })
  function get(id: string) {
    const agent = state.agents.find((a) => a.id === id)
    if (!agent) throw new Error('找不到指定智能体')
    return agent
  }
  router.get('/prompts/:agentId', (req, res) =>
    res.json(promptProfile(state, get(String(req.params.agentId)))),
  )
  router.post('/prompts/:agentId/preview', async (req, res) => {
    const agent = get(String(req.params.agentId))
    const { scene, text, model, prompt, phrases } = previewInput.parse(req.body)
    const active = state.models.find(
      (m) => m.kind === 'chat' && (agent.modelId ? agent.modelId === m.id : m.active),
    )
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const { signal } = controller
    async function sample(item: Agent) {
      signal.throwIfAborted()
      const system = systemPrompt(item)
      if (!model)
        return {
          system,
          reply: responseText(
            item,
            { name: '顾客' },
            scene,
            scene === 'approval' ? '该操作需人工审批，尚未执行。' : '请提供需要查询的订单号。',
            '取消订单',
          ),
        }
      if (!text) throw new Error('请先输入测试问题')
      if (!active) throw new Error('请先配置对话模型')
      const started = Date.now()
      const output = await generate({
        modelId: active.id,
        signal,
        onToken: () => {},
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
      })
      const durationMs = output.modelDurationMs ?? Date.now() - started
      const tokens = generationFields(active.provider, output)
      emit('model.completed', '', {
        source: 'prompt.preview',
        agentId: item.id,
        modelId: active.id,
        model: active.model,
        ...tokens,
        durationMs,
      })
      save()
      return {
        system,
        reply: output.text,
        model: active.model,
        durationMs,
        inputTokens: tokens.inputTokens ?? undefined,
        outputTokens: tokens.outputTokens ?? undefined,
        totalTokens: tokens.totalTokens,
        estimatedTokens: tokens.estimatedTokens,
      }
    }
    const testAgent = { ...agent, prompt, phrases }
    res.json({ live: await sample(agent), candidate: await sample(testAgent) })
  })
  for (const action of ['publish', 'draft'])
    router.post('/prompts/:agentId/' + action, (req, res) => {
      const a = get(String(req.params.agentId))
      const { revision, note, prompt, phrases } = saveInput.parse(req.body)
      if (revision !== promptProfile(state, a).revision) {
        res.status(409).json({ error: '话术或提示词已更新，请重新加载后再试' })
        return
      }
      const operator = res.locals.user.name
      const next: PromptContent = { prompt, phrases }
      const published = { ...a }
      const snapshot = { ...state }
      const profile = updateProfile(snapshot, published, next, note, operator, action === 'publish')
      store.commitConfig(() => {
        if (action === 'publish')
          state.agents = state.agents.map((agent) => (agent === a ? published : agent))
        state.promptProfiles = snapshot.promptProfiles
        emit('config.prompt.' + action, '', { operator, agentId: a.id, revision: profile.revision })
      })
      res.json(profile)
    })
  router.get('/reports', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ reports: store.listExperiments() })
  })
  router.get('/reports/:id', (req, res) => {
    const id = req.params.id
    const report = store.getExperiment(id)
    if (!report) {
      const legacy = store.hasExperiment(id)
      res
        .status(404)
        .json({ error: legacy ? '此报告仅有摘要，请重新评测以保存明细' : '实验报告不存在或已过期' })
      return
    }
    res.set('Cache-Control', 'no-store').json(report)
  })
  router.post('/compare', (req, res) => {
    const { policy, name, parentId, abPercent } = experimentInput.parse(req.body)
    if (parentId && !store.hasExperiment(parentId)) {
      res.status(404).json({ error: '来源实验不存在或已过期' })
      return
    }
    res.json(
      runExperiment(
        store,
        {
          policy: parsePolicy(policy),
          name,
          parentId,
          abPercent,
          operator: res.locals.user.name,
          source: 'manual',
        },
        search,
      ),
    )
  })
  router.post('/apply', (req, res) => {
    if (gated(state, res)) return
    const id = z.uuid().parse(req.body?.id)
    const old = state.policyReports?.some((r) => r.id === id) ? store.getExperiment(id) : undefined
    if (!old || old.appliedAt) {
      res.status(409).json({ error: '报告已应用、已过期或缺少明细，请重新评测' })
      return
    }
    const fresh = compare(state, old.candidate, search)
    if (old.fingerprint !== fresh.fingerprint) {
      res.status(409).json({ error: '策略、评测样本或指标阈值已变化，请重新评测' })
      return
    }
    if (old.candidate.agentId && !fresh.scopeSamples) {
      res.status(409).json({ error: '候选策略指定的智能体没有已标注样本，请补充后重新评测' })
      return
    }
    if (!fresh.total || fresh.next.passed !== fresh.total) {
      res.status(409).json({ error: '回归测试未通过，请先检查测试评估' })
      return
    }
    if (fresh.checks.some((check) => !check.passed)) {
      res.status(409).json({ error: '候选策略未达到指标阈值，请先检查实验结果' })
      return
    }
    store.applyExperiment(old, res.locals.user.name)
    res.json({ ok: true })
  })
  return router
}
