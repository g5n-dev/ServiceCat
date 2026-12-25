import { isReadTransport, needsApproval } from '../capabilityRules.ts'
import type { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Intent, Message, Session, State, Task } from '../shared.ts'
import { effectivePolicy, type Plan } from './intent.ts'
import { callTool, prepare, ToolError } from './tools.ts'
import {
  citedHistoryText,
  deliveryJob,
  knowledgeSource,
  toolAnswer,
  type KnowledgeContext,
} from './taskReply.ts'
import { cardForTask } from '../cards.ts'
import type { KnowledgePrompt } from './knowledgeQuery.ts'
import { builtin, remoteRead } from './taskBuiltin.ts'
import { taskQueue } from './taskQueue.ts'
import { inspectPlan, digest } from './taskPlan.ts'
import { mockResult } from './sandbox.ts'
import { resolveCapability } from './connections.ts'
import {
  allowsPrefetch,
  bindRequest,
  currentRead,
  directStep,
  functionInput,
  type Preparation,
} from './turnPrefetch.ts'
import {
  active,
  pending,
  terminal,
  intentState,
  failedAttempt,
  recoverAttempt,
  type Job,
  type JobStatus,
} from './taskState.ts'
import {
  type actionReceipt,
  type receiptDecision,
  ReceiptConflict,
  controlTask,
  type TaskAction,
} from './taskControl.ts'

export { sessionOrders } from './taskBuiltin.ts'
export { actionReceipt, receiptDecision, ReceiptConflict } from './taskControl.ts'

export type RuntimeContext = KnowledgeContext & {
  sqlDir?: string
  state: State
  save: () => void
  onTaskCommitted?: (job: Task) => void
  commitTask?: (
    job: Task,
    intent: Intent | undefined,
    stage: () => void,
    successors?: Task[],
    related?: Intent[],
  ) => void
  emit: (
    type: string,
    sessionId: string,
    data?: Record<string, unknown>,
    taskId?: string,
    intentId?: string,
  ) => void
  decrypt: (encrypted: string) => string
}

export function createTasks(ctx: RuntimeContext, sessions: Map<string, Session>) {
  const { state, emit, save } = ctx
  state.orders ??= [
    { id: 'SC20260518', status: '未发货', address: '上海市徐汇区' },
    { id: 'SC20260519', status: '已发货', address: '杭州市西湖区' },
  ]
  // Keep the persisted array as a newest-first journal. Queueing, approvals and
  // dependency wakeups do not walk historical jobs or unrelated conversations.
  const byId = new Map<string, Job>()
  const receipts = new Map<string, Job>()
  const group = new Map<string, Job[]>()
  const intents = new Map<string, Intent>()
  const externalTurns = new Map<string, Job>()
  const open = new Map<string, Set<Job>>()
  const children = new Map<string, Job[]>()
  const workers = new Map<string, AbortController>()
  const preparations = new WeakMap<Job, Preparation>()
  const observers = new Map<Job, (failure?: Error) => void>()
  const deferred = new WeakMap<NonNullable<Session['pendingReply']>, Set<Job>>()
  const ready = taskQueue(state, byId, workers)
  const starters = new Map<string, Set<Job>>()
  const timers = new Map<Job, NodeJS.Timeout>()
  let scheduled = false
  let closed = false

  function indexJob(job: Job) {
    byId.set(job.id, job)
    if (job.receipt) receipts.set(job.receipt.receiptId, job)
    if (job.dependsOn) {
      const successors = children.get(job.dependsOn) || []
      successors.push(job)
      children.set(job.dependsOn, successors)
    }
  }

  // Rank orders first dispatches, not completions. A scheduled delay on a
  // higher priority sibling holds the next start, but waiting for approval,
  // a pause, or an in-flight operation cannot stall an independent intent.
  function startKey(job: Job) {
    const intent = intents.get(job.intentId)
    if (!intent?.messageId || !intent.rank || group.get(job.intentId)?.[0] !== job) return
    return job.sessionId + '/' + intent.messageId + '/' + (intent.parentIntentId || '')
  }

  function trackStart(job: Job) {
    const key = startKey(job)
    if (!key) return
    const peers = starters.get(key)
    if (!job.attempts && job.status === 'queued') {
      if (peers) peers.add(job)
      else starters.set(key, new Set([job]))
    } else if (peers?.delete(job)) {
      if (!peers.size) starters.delete(key)
      else requestPump()
    }
  }

  function aheadOfTurn(job: Job) {
    if (job.attempts) return false
    const key = startKey(job)
    if (!key) return false
    const rank = intents.get(job.intentId)!.rank!
    for (const peer of starters.get(key) ?? []) {
      if (intents.get(peer.intentId)!.rank! < rank) return true
    }
    return false
  }

  // The first task of a nested intent depends on the final task of its
  // parent flow. Verify the whole parent as well, including after recovery.
  function parentState(job: Job) {
    const intent = intents.get(job.intentId)
    if (!intent?.parentIntentId) return 'ready'
    const parent = intents.get(intent.parentIntentId)
    const tasks = group.get(intent.parentIntentId)
    if (
      !parent ||
      !tasks?.length ||
      !intent.messageId ||
      parent.messageId !== intent.messageId ||
      (parent.rank && intent.rank && parent.rank >= intent.rank) ||
      group.get(job.intentId)?.[0]?.dependsOn !== tasks.at(-1)?.id ||
      tasks.some(
        (t) => t.sessionId !== job.sessionId || ['failed', 'cancelled', 'uncertain'].includes(t.status),
      )
    )
      return 'failed'
    return tasks.every((t) => t.status === 'completed') ? 'ready' : 'waiting'
  }

  function syncOpen(job: Job) {
    // Rebuild the same private lookup on restart without scanning the task
    // journal for every uncited message in the model's history window.
    if (
      job.status === 'completed' &&
      job.capabilityId === 'knowledge.query' &&
      (job.result as { external?: unknown })?.external
    ) {
      const turnId = intents.get(job.intentId)?.messageId
      if (turnId) externalTurns.set(turnId, job)
    }
    if (pending.includes(job.status) || job.status === 'running') {
      const jobs = open.get(job.sessionId) || new Set<Job>()
      jobs.add(job)
      open.set(job.sessionId, jobs)
    } else {
      const jobs = open.get(job.sessionId)
      jobs?.delete(job)
      if (!jobs?.size) open.delete(job.sessionId)
    }
  }

  function schedule(job: Job) {
    ready.remove(job)
    trackStart(job)
    const timer = timers.get(job)
    if (timer) {
      clearTimeout(timer)
      timers.delete(job)
    }
    if (closed || job.receipt || !pending.includes(job.status)) return
    const prev = job.dependsOn ? byId.get(job.dependsOn) : undefined
    const parent = parentState(job)
    if (
      parent === 'failed' ||
      (job.dependsOn && (!prev || ['cancelled', 'uncertain', 'failed'].includes(prev.status)))
    ) {
      // A previously approved successor must not repeat the same cancellation
      // receipt when its predecessor was withdrawn.
      if (prev?.status === 'cancelled') job.feedback = false
      update(job, 'cancelled', '前置任务未完成')
      return
    }
    if (parent === 'waiting' || job.status !== 'queued' || (prev && prev.status !== 'completed')) return
    if (job.approval && !job.approvedAt) {
      update(job, 'waiting_approval')
      return
    }
    const due = job.due ?? (prev?.updatedAt ?? job.createdAt) + (job.waitMs || 0)
    const timeout = due - Date.now()
    if (timeout > 0) {
      timers.set(
        job,
        setTimeout(() => {
          timers.delete(job)
          schedule(job)
        }, timeout),
      )
      return
    }
    ready.add(job)
    requestPump()
  }

  function event(job: Job, name: string, extras: Record<string, unknown> = {}) {
    emit(
      'execution.' + name,
      job.sessionId,
      {
        capabilityId: job.capabilityId,
        attempts: job.attempts,
        ...(job.sandbox && { sandbox: true }),
        ...extras,
      },
      job.id,
      job.intentId,
    )
  }

  function historyText(session: Session, message: Message, prompt: KnowledgePrompt) {
    const external = message.turnId ? externalTurns.get(message.turnId) : undefined
    return citedHistoryText(
      session,
      message,
      prompt,
      (intentId) => group.get(intentId)?.at(-1),
      ctx,
      external,
    )
  }

  function appendReceipt(session: Session, job: Job) {
    const current = deliveryJob(job, ctx)
    session.updatedAt = Date.now()
    session.messages.push({
      id: randomUUID(),
      role: 'system',
      turnId: intents.get(job.intentId)?.messageId,
      text: toolAnswer(current),
      createdAt: session.updatedAt,
      card: cardForTask(state, current),
      source: knowledgeSource(current),
    })
  }

  // A pending turn normally reports its own result. If it is interrupted
  // while waiting for a sibling, preserve the already completed operation.
  function flushReceipts(session: Session, streamed?: string) {
    const reply = session.pendingReply
    if (!reply) return
    const jobs = deferred.get(reply)
    if (!jobs) return
    // The weak key expires after commit. Keep it if the interruption rolls back.
    for (const job of jobs) {
      if (!terminal.includes(job.status)) continue
      if (streamed?.includes(toolAnswer(deliveryJob(job, ctx)))) continue
      appendReceipt(session, job)
    }
  }

  function persist(job: Job, stage: () => void, related = children.get(job.id), affected?: Intent[]) {
    if (ctx.commitTask) ctx.commitTask(job, intents.get(job.intentId), stage, related, affected)
    else {
      stage()
      save()
    }
  }

  function update(job: Job, status: JobStatus, error?: string, commit = true) {
    if (commit) {
      persist(job, () => update(job, status, error, false))
      afterCommit(job)
      return
    }
    job.status = status
    job.error = error
    job.updatedAt = Date.now()
    const session = sessions.get(job.sessionId)
    const intent = intents.get(job.intentId)
    if (intent) Object.assign(intent, intentState(group.get(intent.id)!))
    event(job, status === 'running' ? 'dispatched' : status, {
      ...(status === 'running' && { input: job.input }),
      ...(['completed', 'failed', 'uncertain'].includes(status) && {
        durationMs: job.updatedAt - job.createdAt,
      }),
      ...(error && { error }),
      ...(status === 'completed' && { result: job.result }),
    })
    if (job.feedback && session && terminal.includes(status)) {
      // Once the original response has returned for approval, its dependent
      // results must reach the customer too. Persist that handoff atomically.
      if (status === 'completed') {
        for (const next of children.get(job.id) ?? []) {
          if (!pending.includes(next.status) || next.feedback) continue
          next.feedback = true
          event(next, 'dependency_ready', { dependsOn: job.id })
        }
      }
      // A reviewed client action already has its own receipt. Only subsequent
      // work needs the normal delivery path.
      if (job.receipt) {
        job.feedback = false
        return
      }
      const reply = session.pendingReply
      const siblings = group.get(job.intentId)!
      const reported = siblings.find((t) => t.status !== 'completed') ?? siblings.at(-1)
      if (reply && reply.turnId === intent?.messageId && reported === job) {
        const jobs = deferred.get(reply) ?? new Set<Job>()
        jobs.add(job)
        deferred.set(reply, jobs)
      } else appendReceipt(session, job)
      job.feedback = false
    }
  }

  function afterCommit(job: Job) {
    if (job.status !== 'queued') preparations.delete(job)
    ctx.onTaskCommitted?.(job)
    syncOpen(job)
    schedule(job)
    if (terminal.includes(job.status)) {
      for (const child of children.get(job.id) ?? []) schedule(child)
    }
    observers.get(job)?.()
  }

  function create(session: Session, plan: Plan, text: string, reads?: Map<Plan, Preparation>): Job[] {
    const jobs: Job[] = []
    if (!plan.calls.length) return jobs
    intents.set(plan.intent.id, plan.intent)
    const parentId = plan.intent.parentIntentId
    const parent = parentId && intents.get(parentId)
    const predecessor =
      parent && parent.messageId === plan.intent.messageId ? group.get(parent.id)?.at(-1) : undefined
    for (const step of plan.calls) {
      const cap = state.capabilities.find((c) => c.id === step.id)!
      const input = functionInput(plan, text)
      const job: Job = {
        id: randomUUID(),
        sessionId: session.id,
        ...(session.simulation?.sandbox && { sandbox: true }),
        intentId: plan.intent.id,
        agentId: session.agentId,
        status: 'created',
        capabilityId: cap.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        input,
        dependsOn: jobs.at(-1)?.id ?? (predecessor?.sessionId === session.id ? predecessor.id : undefined),
        waitMs: step.waitMs,
        approval: step.approval,
        fingerprint: digest(state, session, plan.intent, cap),
        safe: cap.kind === 'builtin' || isReadTransport(cap) || !!cap.idempotent,
      }
      jobs.push(job)
    }
    jobs.at(-1)!.template = plan.reply
    // Validate and enqueue the entire chain before exposing any step to a
    // worker. An orphan in "created" would otherwise be replayed on restart.
    group.set(plan.intent.id, jobs)
    state.tasks.unshift(...jobs.slice().reverse())
    try {
      persist(
        jobs[0],
        () => {
          for (const job of jobs) {
            event(job, 'created', {
              input: job.input,
              rank: plan.intent.rank,
              priority: plan.intent.priority,
              parentIntentId: parentId,
              dependsOn: job.dependsOn,
            })
          }
          for (const job of jobs) {
            const cap = state.capabilities.find((c) => c.id === job.capabilityId)!
            if (cap.kind !== 'builtin') {
              try {
                const started = performance.now()
                const request = prepare(resolveCapability(state, cap), job.input)
                if (
                  reads &&
                  job === jobs[0] &&
                  !job.sandbox &&
                  directStep(plan) &&
                  isReadTransport(cap) &&
                  allowsPrefetch(state, effectivePolicy(state, session.agentId, session.brief), plan)
                ) {
                  reads.set(plan, bindRequest(job, request, plan.intent.revision, started))
                }
              } catch (err) {
                update(job, 'failed', err instanceof ToolError ? err.message : '请检查服务地址及参数', false)
                continue
              }
            }
            event(job, 'validated')
            update(job, job.approval && !parentId ? 'waiting_approval' : 'queued', undefined, false)
          }
        },
        jobs.slice(1),
      )
    } catch (error) {
      state.tasks.splice(0, jobs.length)
      group.delete(plan.intent.id)
      intents.delete(plan.intent.id)
      if (!ctx.commitTask) throw error
      plan.intent.status = 'failed'
      plan.intent.reason = '任务保存失败，任务未执行，请重新发起请求。'
      emit('planning.failed', session.id, { reason: plan.intent.reason }, undefined, plan.intent.id)
      return []
    }
    const read = reads?.get(plan)
    if (read) preparations.set(jobs[0], read)
    for (const job of jobs) indexJob(job)
    for (const job of jobs) afterCommit(job)
    return jobs
  }

  function dispatchPlan(job: Job) {
    const session = sessions.get(job.sessionId)
    const intent = intents.get(job.intentId)
    const checked = inspectPlan(state, session, intent, job)
    if (typeof checked === 'string') {
      update(job, 'failed', checked)
      return
    }
    const { cap, policy } = checked
    if (!job.approvedAt && (job.approval || policy.approval === 'all' || needsApproval(cap))) {
      job.approval = true
      update(job, 'waiting_approval')
      return
    }
    return checked
  }

  async function run(job: Job) {
    const prepared = preparations.get(job)
    preparations.delete(job)
    const plan = dispatchPlan(job)
    if (!plan) return
    const { session, cap, policy } = plan
    // Purely local actions neither yield nor have side effects outside the
    // workspace. Keep the queued checkpoint and commit execution events,
    // verification, order and terminal state in one SQLite transaction.
    const sandbox = session.simulation?.sandbox
    const remote = ctx.externalAnswer && cap.kind === 'builtin' && remoteRead(ctx, session, job)
    const synchronous = !remote && (cap.kind === 'builtin' || !!sandbox) && !session.simulation?.delayMs
    const controller = new AbortController()
    const signal = synchronous
      ? controller.signal
      : AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(policy.timeoutMs, cap.timeoutMs))])
    workers.set(job.id, controller)
    let dispatched = false
    let completing = false
    const attempt = job.attempts + 1
    const start = () => {
      job.attempts = attempt
      job.firstDispatchedAt ??= Date.now()
      update(job, 'running', undefined, false)
    }
    try {
      if (!synchronous) {
        persist(job, start)
        afterCommit(job)
      }
      if (session.simulation?.delayMs) {
        await delay(session.simulation.delayMs, null, { signal })
        signal.throwIfAborted()
        // An edit during simulated latency can change the authorization,
        // destination or policy before the first real side effect.
        if (!dispatchPlan(job)) return
      }
      signal.throwIfAborted()
      if (session.simulation?.fail) throw new ToolError('已触发模拟接口故障', false, true)
      const resolved = resolveCapability(state, cap)
      const read = effectivePolicy(state, session.agentId, session.brief).allowPredict
        ? currentRead(prepared, job)
        : undefined
      let external: import('./knowledgeQuery.ts').ExternalResult | undefined
      if (remote) {
        const candidate = await remote(String(job.input.text), signal, () => {
          if (closed || signal.aborted) return false
          const current = inspectPlan(state, sessions.get(job.sessionId), intents.get(job.intentId), job)
          return (
            typeof current !== 'string' &&
            (current.policy.approval !== 'all' || !!job.approvedAt) &&
            remoteRead(ctx, session, job) === remote
          )
        })
        if (closed) return
        signal.throwIfAborted()
        if (!dispatchPlan(job)) return
        if (remoteRead(ctx, session, job) === remote) external = candidate
      }
      if (cap.kind === 'builtin' || sandbox) {
        // Local side effects, verification, successor handoff and the customer
        // receipt share a single rollback boundary, even after simulated latency.
        persist(job, () => {
          if (synchronous) start()
          if (sandbox && cap.kind !== 'builtin') {
            // Manual retries and recovery must validate the template again,
            // but never enter the credential vault or transport.
            prepare(resolved, job.input)
            job.result = mockResult(sandbox, cap)
          } else job.result = builtin(ctx, session, job, read, external)
          completing = true
          update(job, 'verifying', undefined, false)
          update(job, 'completed', undefined, false)
        })
      } else {
        const connection = cap.connectionId
          ? state.connections?.find((c) => c.id === cap.connectionId)
          : undefined
        const token = resolved.secret ? ctx.decrypt(resolved.secret) : ''
        dispatched = true
        const binding = read?.value.kind === 'binding' ? read.value.request : undefined
        if (binding && read) read.used = true
        const result = await callTool(resolved, job.input, job.id, token, signal, connection, {
          prepared: binding,
          sqlDir: ctx.sqlDir,
          revalidate() {
            const checked = inspectPlan(state, sessions.get(job.sessionId), intents.get(job.intentId), job)
            if (typeof checked === 'string') throw new ToolError(checked)
          },
        })
        if (closed) return
        if (result === undefined) throw new ToolError('外部接口没有返回结果', true)
        completing = true
        persist(job, () => {
          job.result = result
          update(job, 'verifying', undefined, false)
        })
        persist(job, () => update(job, 'completed', undefined, false))
      }
    } catch (err) {
      if (closed) return
      const error = err instanceof ToolError ? err : new ToolError('能力执行失败')
      persist(job, () => {
        // The failed attempt still counts, but the rolled-back dispatch must
        // never remain queued for a different session's next transaction.
        job.attempts = attempt
        const next = failedAttempt(job, {
          completing,
          dispatched,
          cancelled: controller.signal.aborted,
          aborted: signal.aborted,
          retries: policy.retries,
          error,
        })
        if (next.retryMs !== undefined) {
          job.due = Date.now() + next.retryMs
          event(job, 'retrying')
        }
        update(job, next.status, next.error, false)
      })
    } finally {
      workers.delete(job.id)
      requestPump()
    }
    afterCommit(job)
  }

  function requestPump() {
    if (closed || scheduled || !ready.size) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (closed) return
      ready.drain(aheadOfTurn, (job) => {
        void run(job).catch((cause) => {
          // Even recording the failure can fail on an unavailable disk. Leave
          // recovery to the last durable checkpoint, never replay a remote call here.
          const error = new Error('无法保存任务状态，请检查工作空间存储', { cause })
          console.error(error.message, job.id)
          observers.get(job)?.(error)
        })
      })
    })
  }

  function wait(jobs: Job[], signal: AbortSignal) {
    // A position in an approval or paused chain must not block the chat
    // response. Independent jobs still finish before we report their results.
    return new Promise<void>((resolve, reject) => {
      const wake = (failure?: Error) => {
        if (
          !failure &&
          !signal.aborted &&
          !closed &&
          jobs.some((j) => {
            if (!active.includes(j.status)) return false
            let current: Job | undefined = j
            while (current?.dependsOn) {
              current = byId.get(current.dependsOn)
              if (current && ['waiting_approval', 'paused'].includes(current.status)) return false
            }
            return true
          })
        )
          return
        for (const job of jobs) observers.delete(job)
        signal.removeEventListener('abort', abort)
        if (failure) reject(failure)
        else resolve()
      }
      const abort = () => wake()
      for (const job of jobs) observers.set(job, wake)
      signal.addEventListener('abort', abort, { once: true })
      wake()
    })
  }

  function needsReceipt(job: Job) {
    // A turn still in progress will report its own terminal result. Later
    // actions, including those after a restart, need a durable system reply.
    const activeTurn = sessions.get(job.sessionId)?.pendingReply?.turnId
    return !activeTurn || activeTurn !== intents.get(job.intentId)?.messageId
  }

  function reportReceipt(
    target: { session: Session; turnId: string; capabilityId: string } | { id: string; operator: string },
    input: z.infer<typeof actionReceipt>,
  ) {
    let job: Job | undefined
    if ('session' in target) {
      const { session, turnId, capabilityId } = target
      if (!session.messages.some((m) => m.role === 'user' && m.id === turnId)) return false
      // A repeated capability is ambiguous even if only one call still awaits approval.
      const matches = session.intents
        .filter((intent) => intent.messageId === turnId)
        .flatMap((intent) => group.get(intent.id) ?? [])
        .filter((t) => t.sessionId === session.id && t.capabilityId === capabilityId)
      if (matches.length > 1) throw new ReceiptConflict()
      job = matches[0]
    } else job = byId.get(target.id)
    if (!job) return false
    const previous = receipts.get(input.receiptId)
    if (closed) throw new ReceiptConflict()
    if (previous === job && job.receipt?.executedAt === input.executedAt) return true
    const session = sessions.get(job.sessionId)
    const intent = intents.get(job.intentId)
    if (
      previous ||
      job.receipt ||
      job.sandbox ||
      !session ||
      !intent ||
      !session.messages.some((m) => m.role === 'user' && m.id === intent.messageId) ||
      job.status !== 'waiting_approval' ||
      job.approvedAt ||
      job.attempts ||
      parentState(job) !== 'ready' ||
      (job.dependsOn && byId.get(job.dependsOn)?.status !== 'completed')
    )
      throw new ReceiptConflict()
    const source = 'session' in target ? 'entry' : 'admin'
    const reportedAt = Date.now()
    persist(job, () => {
      job.receipt = { ...input, source, reportedAt }
      job.updatedAt = reportedAt
      const operator = 'operator' in target ? target.operator : undefined
      event(job, 'receipt_reported', { ...job.receipt, operator })
    })
    receipts.set(input.receiptId, job)
    afterCommit(job)
    return true
  }

  function pendingDescendants(job: Job) {
    const cascade = new Set<Job>()
    // Only staged descendants may be rolled back with their predecessor.
    // Running workers and external calls retain their own cancellation rules.
    const collect = (parent: Job) => {
      for (const child of children.get(parent.id) ?? [])
        if (child.sessionId === job.sessionId && child !== job && pending.includes(child.status))
          cascade.add(child)
    }
    collect(job)
    for (const child of cascade) collect(child)
    for (const child of cascade) if (child.receipt) throw new ReceiptConflict()
    return cascade
  }

  function cancelDescendants(cascade: Set<Job>) {
    for (const child of cascade) {
      child.feedback = false
      update(child, 'cancelled', '前置任务未完成', false)
    }
  }

  function commitCascade(job: Job, cascade: Set<Job>, stage: () => void) {
    if (!cascade.size) return persist(job, stage)
    const related = [...cascade].map((child) => intents.get(child.intentId)).filter((i) => !!i)
    persist(job, stage, [...cascade], [...new Set(related)])
  }

  function task(
    id: string,
    action: TaskAction,
    operator?: string,
    decision?: z.infer<typeof receiptDecision>,
  ) {
    const job = byId.get(id)
    if (!job) throw new Error('未找到任务')
    if (closed) throw new ReceiptConflict()
    const next = controlTask(job, action, {
      operator,
      decision,
      now: Date.now(),
      parentReady: action !== 'approve' || parentState(job) === 'ready',
      feedback: action === 'cancel' && needsReceipt(job),
      runningCapability:
        action === 'cancel' && job.status === 'running'
          ? state.capabilities.find((c) => c.id === job.capabilityId)
          : undefined,
    })
    const cascade =
      (action === 'cancel' || action === 'reject') && pending.includes(job.status)
        ? pendingDescendants(job)
        : new Set<Job>()
    const stage = () => {
      Object.assign(job, next.patch)
      if (next.event) event(job, next.event, next.data)
      if (next.status) update(job, next.status, next.error, false)
      cancelDescendants(cascade)
      if (operator)
        emit(
          'task.control',
          job.sessionId,
          { action, operator, ...(job.sandbox && { sandbox: true }) },
          job.id,
          job.intentId,
        )
    }
    commitCascade(job, cascade, stage)
    // No timer, dependency, observer or worker sees an uncommitted action.
    if (next.abort) workers.get(job.id)?.abort()
    else afterCommit(job)
    for (const child of cascade) afterCommit(child)
  }

  function revoke(session: Session, all: boolean, only?: ReadonlySet<string>) {
    // An explicit refusal targets only the specified intents, even if none
    // match. General corrections act on the last turn and a stop on all work.
    const candidates = Array.from(open.get(session.id) ?? []).reverse()
    let reported = false
    const message = (job: Task) => intents.get(job.intentId)?.messageId
    for (const job of candidates) {
      if (!all && (only ? !only.has(job.intentId) : message(job) !== message(candidates[0]))) continue
      if (job.receipt) {
        reported = true
        // A scoped withdrawal can select only the parent intent. Cancel its
        // nested dependants too, leaving the receipt for a human to resolve.
        const cascade = pendingDescendants(job)
        const previous = job.receipt
        commitCascade(job, cascade, () => {
          // A withdrawal must survive trace retention and invalidate an open
          // decision, including two requests arriving within a millisecond.
          const withdrawalAt = Math.max(Date.now(), (previous.withdrawalAt ?? 0) + 1)
          job.receipt = { ...previous, withdrawalAt }
          job.updatedAt = withdrawalAt
          event(job, 'receipt_withdrawal_requested')
          cancelDescendants(cascade)
        })
        for (const child of cascade) afterCommit(child)
      } else if (job.status === 'running') {
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        if (cap?.kind === 'builtin' || (cap && isReadTransport(cap))) workers.get(job.id)?.abort()
        else event(job, 'cancellation_unavailable')
      } else if (pending.includes(job.status)) {
        // A customer correction or emergency stop gets its own chat reply.
        job.feedback = false
        update(job, 'cancelled')
      }
    }
    return reported
  }

  for (const s of sessions.values()) for (const i of s.intents) intents.set(i.id, i)
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    const job = state.tasks[i]
    const siblings = group.get(job.intentId) || []
    siblings.push(job)
    group.set(job.intentId, siblings)
    indexJob(job)
  }
  for (const job of byId.values()) {
    syncOpen(job)
    // A planner's observation cannot be replayed or pushed to a customer as
    // an execution receipt after loss of the authorizing generation.
    if (!terminal.includes(job.status) && intents.get(job.intentId)?.modelSelected === true) {
      job.feedback = false
      update(job, 'cancelled')
      continue
    }
    if (job.status === 'verifying' && job.result !== undefined) update(job, 'completed')
    else if (['created', 'running'].includes(job.status)) {
      job.feedback = true
      const needsParent = job.approval && !job.approvedAt
      const next = recoverAttempt(job, !needsParent || parentState(job) === 'ready')
      update(job, next.status, next.error)
    } else if (pending.includes(job.status)) schedule(job)
  }
  return {
    create,
    wait,
    task,
    reportReceipt,
    revoke,
    historyText,
    flushReceipts,
    // Walk one conversation newest first without scanning
    // unrelated task history or loading deferred connector payloads.
    *sessionTasks(session: Session): Generator<Task> {
      for (let n = session.intents.length - 1; n >= 0; n--) {
        const jobs = group.get(session.intents[n].id)
        if (!jobs) continue
        for (let j = jobs.length - 1; j >= 0; j--) if (jobs[j].sessionId === session.id) yield jobs[j]
      }
    },
    close() {
      closed = true
      for (const timer of timers.values()) clearTimeout(timer)
      for (const worker of workers.values()) worker.abort()
      for (const wake of observers.values()) wake()
    },
  }
}
