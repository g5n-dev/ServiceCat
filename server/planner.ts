import { isDeepStrictEqual } from 'node:util'
import { chooseReads } from '../plannerSearch.ts'
import {
  readKey,
  workerNames,
  type PlannedRead,
  type PlannerReason,
  type PlanningAgent,
  type PlannerStep,
  type PlanningTrace,
} from '../planning.ts'
import type { Agent, Session, Task, TurnCaseInfo } from '../shared.ts'
import type { Generate } from '../models.ts'
import type { RuntimeContext } from './tasks.ts'
import { effectivePolicy, type Plan } from './intent.ts'
import { deliveryJob, toolAnswer } from './taskReply.ts'
import { unconfirmedAnswer } from './knowledgeQuery.ts'
import { redactPII, detectInjection } from './turnSafety.ts'
import { askPlanner } from './plannerModel.ts'
import { authorizeRead, plannerFor, readGoals } from './plannerGoals.ts'

type Context = RuntimeContext & { generate: Generate }
type Request = {
  session: Session
  agent: Agent
  profile: PlanningAgent
  text: string
  turnId: string
  plans: Plan[]
  info: TurnCaseInfo
  restricted: boolean
  signal: AbortSignal
  accept: () => void
  checkpoint: () => void
  execute: (plan: Plan, signal: AbortSignal, dispatched: (id: string) => void) => Promise<Task | undefined>
}
type RecordOfRead = { read: PlannedRead; job?: Task; verdict: PlannerReason }

export function stoppedTrace(
  trace: PlanningTrace,
  reason: 'cancelled' | 'recovered' | 'saveFailed' | 'timeout' | 'changed' | 'failed',
): PlanningTrace {
  const duration = Math.max(0, Date.now() - trace.start)
  const cancelled = reason === 'cancelled' || reason === 'recovered'
  return {
    ...trace,
    duration,
    status: cancelled ? 'cancelled' : 'failed',
    steps: [
      ...trace.steps
        .filter((step) => step.node !== 'merge')
        .map((step): PlannerStep =>
          step.status === 'running'
            ? {
                ...step,
                status: cancelled ? 'cancelled' : 'blocked',
                duration: Math.max(0, duration - step.start),
                reason,
              }
            : step,
        ),
      {
        node: 'merge',
        round: trace.steps.at(-1)?.round ?? 0,
        start: duration,
        duration: 0,
        status: cancelled ? 'cancelled' : 'blocked',
        reason,
      },
    ],
  }
}

function receipt(ctx: Context, job: Task, read: PlannedRead, profile: PlanningAgent) {
  if (job.status !== 'completed' || job.capabilityId !== read.tool) return { verdict: 'failed' as const }
  const safe = deliveryJob(job, ctx)
  const value = safe.result as {
    message?: string
    knowledgeNeedsReview?: boolean
    tracking?: string
    orderId?: string
  }
  if (
    !value?.message ||
    value.knowledgeNeedsReview ||
    value.message === unconfirmedAnswer ||
    value.message.startsWith('暂时没有找到匹配的资料') ||
    detectInjection(value.message) ||
    (read.subject && value.orderId !== job.input.orderId)
  )
    return { verdict: 'empty' as const }
  const text = redactPII(toolAnswer(safe))
  if (!text.trim() || detectInjection(text)) return { verdict: 'empty' as const }
  if (profile.verification === 'crosscheck' && read.tool === 'logistics.query' && !value.tracking)
    return { verdict: 'noShipment' as const, text }
  return { verdict: 'verified' as const, text }
}

export async function runPlanner(ctx: Context, req: Request) {
  const { state, emit } = ctx
  const { session, agent, text, profile, turnId, info, signal } = req
  const policy = structuredClone(effectivePolicy(state, agent.id))
  const host = structuredClone(agent)
  const roles = [...new Set([profile.modelId, profile.reviewerId].filter(Boolean))]
  const models = roles.map((id) => state.models.find((m) => m.id === id))
  const trial = !!session.plannerTest
  const limit = Math.min(
    profile.maxReads,
    trial ? profile.maxReads : (agent.assistance?.readLimit ?? profile.maxReads),
  )
  const parallel = Math.min(profile.parallel, policy.maxConcurrent, limit)
  const timeoutMs = Math.min(profile.timeoutMs, policy.timeoutMs)
  const trace: PlanningTrace = {
    profile: structuredClone(profile),
    source: trial ? 'studio' : 'conversation',
    start: Date.now(),
    hostName: agent.name,
    models: models.flatMap((m) => (m ? [{ id: m.id, name: m.name, model: m.model }] : [])),
    status: 'running',
    limit,
    parallel,
    timeoutMs,
    steps: [],
  }
  info.planning = trace
  const elapsed = () => Math.max(0, Date.now() - trace.start)
  let round = 0
  const begin = (node: PlannerStep['node'], reason: PlannerReason, fields: Partial<PlannerStep> = {}) => {
    const step: PlannerStep = { node, reason, round, status: 'running', start: elapsed(), ...fields }
    trace.steps.push(step)
    return step
  }
  function end(step: PlannerStep, reason: PlannerReason, status: PlannerStep['status'] = 'done') {
    step.reason = reason
    step.status = status
    step.duration = Math.max(0, elapsed() - step.start)
  }
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    emit(type, session.id, {
      turnId,
      plannerId: profile.id,
      version: profile.version,
      source: trace.source,
      ...extra,
    })
  const goal = begin('goal', trial ? 'manual' : 'accepted')
  const input = readGoals({ ...req, state })
  if (input.reason) {
    end(goal, input.reason, 'blocked')
    trace.status = trial ? 'blocked' : 'bypassed'
    trace.duration = elapsed()
    if (!trial) return
    event('planner.completed', { status: trace.status, reason: input.reason })
    return {
      text:
        input.reason === 'uncertain'
          ? '请明确要查询的事项，并在本轮提供对应订单号。'
          : '本次试跑仅支持已授权的只读查询，未执行业务操作。',
    }
  }
  req.accept()
  end(goal, goal.reason)
  event('planner.started')
  const deadline = AbortSignal.timeout(timeoutMs)
  const work = AbortSignal.any([signal, deadline])
  const records: RecordOfRead[] = []
  const tried = new Set<string>()
  const rules = state.rules
  const caps = state.capabilities
  const changed = new Error('规划授权已变化')
  function current() {
    work.throwIfAborted()
    if (elapsed() >= timeoutMs) throw deadline
    const live = state.agents.find((a) => a.id === agent.id)
    if (
      !live?.enabled ||
      session.status !== 'active' ||
      session.pendingReply?.turnId !== turnId ||
      !isDeepStrictEqual(trace.profile, plannerFor(state, session)) ||
      !isDeepStrictEqual(live, host) ||
      roles.some((id, i) => !models[i] || models[i] !== state.models.find((m) => m.id === id)) ||
      !isDeepStrictEqual(policy, effectivePolicy(state, agent.id)) ||
      state.rules !== rules ||
      state.capabilities !== caps
    )
      throw changed
    return live
  }
  const planFor = (read: PlannedRead) => {
    const plan = authorizeRead(state, current(), profile, read, text, input)
    if (!plan) throw changed
    return plan
  }
  const ask = async (
    step: PlannerStep,
    modelId: string,
    reads: PlannedRead[],
    observations?: PlannerReason[],
  ) => {
    current()
    step.modelId = modelId
    req.checkpoint()
    const result = await askPlanner(ctx, {
      reads,
      modelId,
      observations,
      instruction: profile.instruction,
      questions: reads.map((r) => input.questions.get(readKey(r)) ?? text),
      text,
      sessionId: session.id,
      turnId,
      signal: work,
    })
    current()
    if (typeof result === 'string') {
      step.modelIssue = result
      return
    }
    return result
  }
  let replans = 0
  let exhausted = false
  const fallback = profile.fallback === 'human' ? '建议转人工核实。' : '请核对订单号或补充具体问题。'
  try {
    const decomposition = begin('decompose', 'local')
    const candidates = [...input.goals, ...input.proposals]
    const advice = profile.modelId ? await ask(decomposition, profile.modelId, candidates) : undefined
    const optional = advice ?? (trial ? input.proposals : [])
    const queue = [...input.goals, ...input.proposals.filter((p) => optional.includes(p))]
    let preferred = advice?.map(readKey) ?? []
    decomposition.reads = [...queue]
    end(
      decomposition,
      decomposition.modelIssue ?? (advice ? 'suggested' : 'local'),
      decomposition.modelIssue ? 'warning' : 'done',
    )
    const requested = [...queue]
    while (queue.length && tried.size < limit) {
      current()
      round++
      const strategy = begin('strategy', profile.strategy)
      const { selected, scores } = chooseReads(queue, profile, limit - tried.size, parallel, preferred)
      if (!selected.length) throw changed
      strategy.reads = selected
      strategy.scores = scores
      end(strategy, profile.strategy)
      const batch = selected.map((read) => {
        const key = readKey(read)
        if (tried.has(key)) throw changed
        tried.add(key)
        queue.splice(queue.indexOf(read), 1)
        return { read, plan: planFor(read), step: begin('execute', 'dispatched', { reads: [read] }) }
      })
      const results = await Promise.all(
        batch.map(async ({ read, plan, step }): Promise<RecordOfRead> => {
          current()
          const job = await req.execute(plan, work, (id) => {
            step.taskId = id
          })
          work.throwIfAborted()
          if (!job) {
            end(step, 'taskRejected', 'blocked')
            return { read, verdict: 'taskRejected' }
          }
          end(
            step,
            job.status === 'completed' ? 'completed' : 'failed',
            job.status === 'completed' ? 'done' : 'warning',
          )
          const { verdict } = receipt(ctx, job, read, profile)
          return { job, read, verdict }
        }),
      )
      current()
      records.push(...results)
      const evaluation = begin('evaluate', 'verified', { reads: selected })
      const observed = results.filter((r) => r.job)
      const veto =
        profile.reviewerId && observed.length
          ? await ask(
              evaluation,
              profile.reviewerId,
              observed.map((r) => r.read),
              observed.map((r) => r.verdict),
            )
          : undefined
      for (const item of results)
        if (veto?.includes(item.read) && item.verdict === 'verified') item.verdict = 'review'
      evaluation.verdicts = results.map((item) => item.verdict)
      const issues = results.filter((item) => item.verdict !== 'verified')
      const needs = issues.filter(
        (item) =>
          !(
            item.verdict === 'noShipment' &&
            records.some(
              (r) =>
                r.read.subject === item.read.subject &&
                r.read.tool === 'order.query' &&
                r.verdict === 'verified',
            )
          ),
      )
      end(
        evaluation,
        needs[0]?.verdict ?? evaluation.modelIssue ?? 'verified',
        needs.length || evaluation.modelIssue ? 'warning' : 'done',
      )
      if (!needs.length) continue
      const replan = begin('replan', 'pending')
      if (tried.size >= limit || replans >= profile.replans) {
        end(replan, tried.size >= limit ? 'limit' : 'replanLimit', 'warning')
        continue
      }
      const extra: PlannedRead[] = []
      for (const { read, job } of needs) {
        if (!job || read.tool !== 'logistics.query' || !profile.tools.includes('order.query')) continue
        const alternative: PlannedRead = { tool: 'order.query', subject: read.subject }
        if (tried.has(readKey(alternative)) || queue.some((r) => readKey(r) === readKey(alternative)))
          continue
        if (authorizeRead(state, current(), profile, alternative, text, input)) extra.push(alternative)
      }
      queue.unshift(...extra)
      if (!queue.length) {
        end(replan, 'exhausted', 'warning')
        continue
      }
      replans++
      // Rebuild the frontier from confirmed failures, without repeating a
      // previous call or widening the original subject and permission set.
      preferred = [...extra, ...queue.filter((q) => !needs.some((n) => q.subject === n.read.subject))].map(
        readKey,
      )
      replan.reads = [...queue]
      end(replan, extra.length ? 'alternate' : 'pending')
      event('planner.replanned', { round, reason: replan.reason, remaining: queue.length })
    }
    current()
    exhausted = queue.length > 0
    const merge = begin('merge', 'merged')
    const included: PlannedRead[] = []
    const lines: string[] = []
    const unique = new Set<string>()
    // Recheck both permissions and publication immediately before delivery.
    // Only the executor's verified text is eligible. No model writes this answer.
    for (const item of records) {
      planFor(item.read)
      if (!item.job || item.verdict !== 'verified') continue
      const check = receipt(ctx, item.job, item.read, profile)
      if (check.verdict !== 'verified' || !check.text) continue
      included.push(item.read)
      if (!unique.has(check.text))
        lines.push(
          profile.format === 'sources' ? workerNames[item.read.tool] + ' · ' + check.text : check.text,
        )
      unique.add(check.text)
    }
    const resolved = requested.every((read) =>
      included.some(
        (r) =>
          readKey(r) === readKey(read) ||
          (r.subject === read.subject &&
            r.tool === 'order.query' &&
            read.tool === 'logistics.query' &&
            records.some((x) => x.read === read && x.verdict === 'noShipment')),
      ),
    )
    merge.reads = included
    const complete = lines.length && resolved && !exhausted
    trace.status = complete ? 'completed' : lines.length ? 'partial' : 'failed'
    end(
      merge,
      complete ? 'merged' : exhausted ? 'limit' : lines.length ? 'partial' : profile.fallback,
      complete ? 'done' : 'warning',
    )
    trace.duration = elapsed()
    event('planner.completed', {
      status: trace.status,
      reads: trace.steps.filter((s) => s.taskId).length,
      replans,
      durationMs: trace.duration,
    })
    if (!complete) lines.push((lines.length ? '其余信息未能核实。' : '暂时无法核实。') + fallback)
    const single = included.length === 1 ? records.find((r) => r.read === included[0])?.job : undefined
    return { text: lines.join('\n'), job: single }
  } catch (error) {
    signal.throwIfAborted()
    const reason =
      deadline.aborted || error === deadline ? 'timeout' : error === changed ? 'changed' : 'failed'
    info.planning = stoppedTrace(trace, reason)
    if (reason === 'failed') throw error
    event('planner.completed', {
      status: 'failed',
      reason,
      reads: trace.steps.filter((s) => s.taskId).length,
      replans,
    })
    return { text: reason === 'timeout' ? '本次查询超时，请稍后重试。' : '查询配置已变化，请重新发起请求。' }
  }
}
