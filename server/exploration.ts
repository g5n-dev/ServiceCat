import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { Router } from 'express'
import { z } from 'zod'
import type { ExplorationConfig, ExplorationResult, ExplorationState } from '../exploration.ts'
import {
  generationFields,
  generationUsage,
  type Generate,
  type Generation,
  type ModelConfig,
} from '../models.ts'
import type { Task } from '../shared.ts'
import type { openStore } from './store.ts'
import { instruction, parseFindings, schema, simulate, stamp } from './explorationChecks.ts'

const options = z.strictObject({
  enabled: z.boolean(),
  modelId: z.string().max(128),
  dailyLimit: z.number().int().min(1).max(100),
  revision: z.number().int().nonnegative(),
})
const today = () => new Date().toISOString().slice(0, 10)
const defaults: ExplorationState = {
  enabled: false,
  modelId: '',
  dailyLimit: 10,
  revision: 0,
  used: 0,
  day: '',
  binding: '',
  results: [],
}
const binding = (m: ModelConfig) => stamp([m.id, m.provider, m.model, m.baseUrl])
const changed = '任务或配置已变化'
const unavailable = '请重新确认探索模型'
const exhausted = '已达每日探索上限'
type Ticket = {
  job: Task
  result: ExplorationResult
  snapshot: string
  revision: number
  model: ModelConfig
  started?: number
  summary: ReturnType<typeof simulate>['summary']
  controller: AbortController
}

export function createExploration(
  store: ReturnType<typeof openStore>,
  generate: Generate,
  search?: KnowledgeSearch,
) {
  const router = Router()
  const { state } = store
  const current = () => state.exploration ?? defaults
  const model = (id: string) => state.models.find((m) => m.id === id && m.kind === 'chat')
  function config(): ExplorationConfig {
    const { enabled, modelId, dailyLimit, revision, day, used } = current()
    return { enabled, modelId, dailyLimit, revision, used: day === today() ? used : 0 }
  }
  const find = (id: string) => state.tasks.find((t) => t.id === id)
  const pending = (job: Task) =>
    job.status === 'waiting_approval' && !job.sandbox && !store.getSession(job.sessionId)?.simulation?.sandbox
  const running = new Map<string, Ticket>()
  let closed = false
  let serial = Promise.resolve()
  // A process restart must not resubmit a paid request. Its reserved daily slot
  // is retained, and an administrator may choose to make a new attempt.
  function read(job: Task) {
    const stored = current().results.find((r) => r.result.taskId === job.id)
    if (!stored) return null
    const { result, snapshot } = stored
    // A pre-action recommendation must never stand in for receipt verification.
    if (!!job.receipt !== !!result.postAction) return null
    if (result.status === 'running' && !running.has(job.id))
      return { ...result, status: 'failed' as const, reason: '探索已中断' }
    const selected = model(current().modelId)
    if (
      result.status === 'ready' &&
      pending(job) &&
      (!selected || snapshot !== stamp([binding(selected), simulate(state, job, search).snapshot]))
    )
      return { ...result, status: 'expired' as const, reason: changed, findings: undefined }
    return result
  }
  function valid(t: Ticket) {
    const selected = model(current().modelId)
    return (
      !closed &&
      !t.controller.signal.aborted &&
      pending(t.job) &&
      current().revision === t.revision &&
      selected &&
      binding(selected) === binding(t.model) &&
      stamp([binding(selected), simulate(state, t.job, search).snapshot]) === t.snapshot
    )
  }
  function finish(t: Ticket, output?: Generation) {
    if (closed) return
    const { job, result, model } = t
    const fresh = valid(t)
    const findings = fresh && output ? parseFindings(output.text, result.checks) : undefined
    const status = !fresh ? 'expired' : findings ? 'ready' : 'failed'
    const reason = !fresh
      ? changed
      : !output
        ? '模型调用失败或超时'
        : !findings
          ? '模型未返回有效建议'
          : undefined
    const done: ExplorationResult = {
      ...result,
      status,
      reason,
      findings,
      ...(output && { usage: generationUsage(output) }),
    }
    store.commitConfig(() => {
      const before = current()
      state.exploration = {
        ...before,
        results: before.results.map((r) => (r.result === result ? { ...r, result: done } : r)),
      }
      store.emit('exploration.finished', '', { taskId: job.id, status, reason })
      if ((output || fresh) && t.started !== undefined) {
        const info = {
          scene: 'exploration',
          taskId: job.id,
          modelId: model.id,
          model: model.model,
          provider: model.provider,
          durationMs: output?.modelDurationMs ?? Math.round(performance.now() - t.started),
        }
        store.emit(
          output ? 'model.completed' : 'model.failed',
          '',
          output ? { ...info, ...generationFields(model.provider, output) } : info,
        )
      }
    })
  }
  async function run(t: Ticket) {
    let response: Generation | undefined
    try {
      if (!valid(t)) return
      t.started = performance.now()
      response = await generate({
        startedAt: t.started,
        modelId: t.model.id,
        outputLimit: 512,
        ollamaSchema: schema,
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: JSON.stringify(t.summary) },
        ],
        signal: AbortSignal.any([t.controller.signal, AbortSignal.timeout(30000)]),
        onToken: () => {},
      })
    } catch {
      // Provider messages can contain request details. Only show controlled diagnostics.
    } finally {
      try {
        finish(t, response)
      } finally {
        running.delete(t.job.id)
      }
    }
  }
  function start(job: Task, source: ExplorationResult['source'], operator?: string) {
    if (running.has(job.id)) return running.get(job.id)!.result
    const previous = read(job)
    if (previous?.status === 'running' || previous?.status === 'ready' || (previous && source === 'auto'))
      return previous
    const before = current()
    const selected = model(before.modelId)
    if (!selected || binding(selected) !== before.binding) throw Error(unavailable)
    const { used } = config()
    if (used >= before.dailyLimit || running.size >= 100) throw Error(exhausted)
    const { checks, summary, snapshot: plan } = simulate(state, job, search)
    const snapshot = stamp([binding(selected), plan])
    const result: ExplorationResult = {
      ...(job.receipt && { postAction: true }),
      taskId: job.id,
      at: Date.now(),
      status: 'running',
      source,
      model: selected.model,
      checks,
    }
    const ticket = {
      job,
      result,
      snapshot,
      summary,
      model: selected,
      revision: before.revision,
      controller: new AbortController(),
    }
    // Persist the reservation and audit before scheduling a single model call.
    // At most one active transport per workspace, including manual attempts.
    store.commitConfig(() => {
      const results = [{ result, snapshot }, ...before.results.filter((r) => r.result.taskId !== job.id)]
      // Never evict an in-flight reservation across a UTC day boundary.
      if (results.length > 100)
        results.splice(
          results.findLastIndex((r, i) => i > 0 && !running.has(r.result.taskId)),
          1,
        )
      state.exploration = { ...before, day: today(), used: used + 1, results }
      store.emit('exploration.started', '', { taskId: job.id, source, operator, modelId: selected.id })
    })
    running.set(job.id, ticket)
    serial = serial
      .then(() => run(ticket))
      .catch(() => {
        console.warn('沙箱探索结果保存失败')
      })
    return result
  }
  // React only to committed transitions. Subscribing as an SSE client here
  // would buffer pre-login changes and replay them after a new snapshot.
  function committed(job: Task) {
    if (closed) return
    if (job.status !== 'waiting_approval') {
      running.get(job.id)?.controller.abort()
      return
    }
    const prior = running.get(job.id)
    if (job.receipt && prior && !prior.result.postAction) prior.controller.abort()
    const { enabled, revision } = current()
    if (!enabled || job.sandbox) return
    const trigger = () => {
      if (closed || current().revision !== revision || !pending(job)) return
      try {
        start(job, 'auto')
      } catch (error) {
        if (!(error instanceof Error && [unavailable, exhausted].includes(error.message)))
          console.warn('沙箱探索未启动')
      }
    }
    if (prior) void serial.then(trigger)
    else queueMicrotask(trigger)
  }
  router.get('/', (_req, res) => res.json(config()))
  router.post('/', (req, res) => {
    const next = options.parse(req.body)
    const before = current()
    if (next.revision !== before.revision) return res.status(409).json({ error: '配置已更新，请刷新后重试' })
    const selected = model(next.modelId)
    if ((next.enabled || next.modelId) && !selected) throw Error(unavailable)
    store.commitConfig(() => {
      state.exploration = {
        ...before,
        ...next,
        revision: next.revision + 1,
        binding: selected ? binding(selected) : '',
      }
      store.emit('exploration.configured', '', {
        operator: res.locals.user.name,
        ...next,
        revision: next.revision + 1,
      })
    })
    for (const item of running.values()) item.controller.abort()
    res.json(config())
  })
  router.get('/:id', (req, res) => {
    const job = find(req.params.id)
    if (!job) return res.status(404).json({ error: '未找到任务' })
    res.json({ result: read(job) })
  })
  router.post('/:id', (req, res) => {
    z.strictObject({}).parse(req.body)
    const job = find(req.params.id)
    if (!job) return res.status(404).json({ error: '未找到任务' })
    if (!pending(job)) return res.status(409).json({ error: '仅待审批的非沙盒任务可探索' })
    try {
      res.json({ result: start(job, 'manual', res.locals.user.name) })
    } catch (error) {
      if (error instanceof Error && error.message === exhausted)
        return res.status(429).json({ error: exhausted })
      throw error
    }
  })
  return {
    router,
    committed,
    close() {
      closed = true
      for (const item of running.values()) item.controller.abort()
    },
  }
}
