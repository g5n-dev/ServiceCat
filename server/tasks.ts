import { isReadTransport, needsApproval } from '../capabilityRules.ts'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Intent, Message, Session, State, Task } from '../shared.ts'
import { effectivePolicy, isWrite, type Plan } from './intent.ts'
import { callTool, prepare, ToolError } from './tools.ts'
import { deliveryJob, knowledgeSource, toolAnswer, type KnowledgeContext } from './taskReply.ts'
import { cardForTask } from '../cards.ts'
import { agentAnswer, resolveAnswer, unconfirmedAnswer, type KnowledgePrompt } from './knowledgeQuery.ts'
import { taskQueue } from './taskQueue.ts'
import { inspectPlan, digest, orderAction } from './taskPlan.ts'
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

const receiptId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/)
export const actionReceipt = z.strictObject({
  receiptId,
  executedAt: z
    .number()
    .int()
    .positive()
    .refine((value) => value <= Date.now()),
})
export const receiptDecision = z.strictObject({
  receiptId,
  withdrawalAt: z.number().int().positive().optional(),
  note: z.string().trim().min(1).max(500),
})
export class ReceiptConflict extends Error {
  constructor() {
    super('回执或任务状态已变化，请刷新后核实。')
  }
}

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

type Job = Task & {
  sandbox?: boolean
  dependsOn?: string
  waitMs?: number
  due?: number
  fingerprint?: string
  approvedAt?: number
  approval?: boolean
  feedback?: boolean
  template?: string
  agentId?: string
  safe?: boolean
}
const pending = ['waiting_approval', 'queued', 'paused']
const active = ['queued', 'running', 'verifying']
export function sessionOrders(state: State, session: Session) {
  if (!session.simulation?.sandbox) return state.orders
  return (session.sandboxOrders ??= structuredClone(state.orders ?? []))
}

function builtin(
  { state, search, promptFilter }: RuntimeContext,
  session: Session,
  job: Job,
  read?: Preparation,
) {
  const id = job.capabilityId
  if (id === 'human.transfer') {
    if (session.status === 'active') session.status = 'human'
    return { message: session.status === 'human' ? '已转交人工客服。' : '会话已关闭或暂停，未能转接。' }
  }
  if (id === 'knowledge.query') {
    const { hit, needsReview } = resolveAnswer(search, String(job.input.text))
    if (needsReview) return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
    if (hit)
      return {
        message: hit.passage,
        source: { title: hit.title, scope: hit.scope },
        documentId: hit.id,
        ...(hit.entityId && { documentEntityId: hit.entityId }),
        ...(hit.liveRevision && { documentRevision: hit.liveRevision }),
      }
    // Very short questions may select a note even when document relevance
    // is insufficient. Check the answer itself before the task is persisted.
    const cached = read?.value.kind === 'note' ? read.value.note : undefined
    if (read && cached) read.used = true
    const note =
      cached ??
      agentAnswer(String(job.input.text), state.agents.find((a) => a.id === session.agentId)?.knowledge || '')
    if (note && promptFilter && promptFilter().filterCopies(note) !== note)
      return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
    return { message: note || '暂时没有找到匹配的资料。请补充具体问题，或转接人工客服。' }
  }
  if (read?.value.kind === 'order') {
    if (job.sandbox) sessionOrders(state, session)
    read.used = true
    return read.value.result
  }
  // Replace the private snapshot before a write so commitTask's shallow session
  // checkpoint can restore it without touching the workspace order book.
  if (job.sandbox && isWrite(id))
    session.sandboxOrders = structuredClone(session.sandboxOrders ?? state.orders ?? [])
  return orderAction(sessionOrders(state, session), job)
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

  // Bind a cited answer to its original execution, including after restart.
  // A title can be reused, so an untraceable citation is unsafe to replay.
  function historyText(session: Session, message: Message, prompt: KnowledgePrompt) {
    const { source, turnId, text } = message
    if (!source) return prompt.filterCopies(text)
    if (!turnId) return ''
    const intent = session.intents.findLast((item) => {
      if (item.messageId !== turnId) return false
      const last = group.get(item.id)?.at(-1)
      return last && knowledgeSource(last)?.scope === source.scope
    })
    const job = intent && group.get(intent.id)?.at(-1)
    if (!job || job.sessionId !== session.id) return ''
    const { documentEntityId, documentRevision } = job.result as {
      documentEntityId?: string
      documentRevision?: string
    }
    if (
      documentEntityId &&
      documentRevision &&
      prompt.isCurrent(source.scope, documentEntityId, documentRevision)
    )
      return text
    // Keep independently verified results, such as the order in a mixed turn.
    const quoted = toolAnswer(job)
    return text.includes(quoted) ? prompt.filterCopies(text.replace(quoted, '').trim()) : ''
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
      if (!['completed', 'failed', 'uncertain', 'cancelled'].includes(job.status)) continue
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

  function update(job: Job, status: string, error?: string, commit = true) {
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
    if (intent) {
      const siblings = group.get(intent.id)!
      const list = siblings.map((t) => t.status)
      const critical = siblings.find((t) => ['failed', 'uncertain'].includes(t.status))
      intent.status = critical
        ? 'failed'
        : list.every((s) => s === 'completed')
          ? 'completed'
          : siblings.some((t) => t.receipt && !t.receipt.review)
            ? 'waiting_approval'
            : list.includes('cancelled')
              ? 'cancelled'
              : list.includes('waiting_approval')
                ? 'waiting_approval'
                : 'executing'
      intent.reason = critical?.error || siblings.find((t) => t.status === 'cancelled')?.error
    }
    event(job, status === 'running' ? 'dispatched' : status, {
      ...(status === 'running' && { input: job.input }),
      ...(['completed', 'failed', 'uncertain'].includes(status) && {
        durationMs: job.updatedAt - job.createdAt,
      }),
      ...(error && { error }),
      ...(status === 'completed' && { result: job.result }),
    })
    if (job.feedback && session && ['completed', 'failed', 'uncertain', 'cancelled'].includes(status)) {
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
    if (['completed', 'failed', 'cancelled', 'uncertain'].includes(job.status)) {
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
    const synchronous = (cap.kind === 'builtin' || !!sandbox) && !session.simulation?.delayMs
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
          } else job.result = builtin(ctx, session, job, read)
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
      const uncertain = dispatched && !job.safe && (signal.aborted || error.uncertain)
      persist(job, () => {
        // The failed attempt still counts, but the rolled-back dispatch must
        // never remain queued for a different session's next transaction.
        job.attempts = attempt
        if (completing) {
          if (dispatched) update(job, 'uncertain', '外部操作结果未能保存，请人工核实，暂勿重复提交。', false)
          else update(job, 'failed', '执行结果写入失败，本地操作已回滚，请重试。', false)
        } else if (controller.signal.aborted && !uncertain) update(job, 'cancelled', undefined, false)
        else if (job.safe && (signal.aborted || error.transient) && attempt <= policy.retries) {
          job.due = Date.now() + 200 * 2 ** (attempt - 1)
          event(job, 'retrying')
          update(job, 'queued', undefined, false)
        } else
          update(job, uncertain ? 'uncertain' : 'failed', signal.aborted ? '执行超时' : error.message, false)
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
    action: 'approve' | 'cancel' | 'pause' | 'resume' | 'retry' | 'accept' | 'reject',
    operator?: string,
    decision?: z.infer<typeof receiptDecision>,
  ) {
    const job = byId.get(id)
    if (!job) throw new Error('未找到任务')
    const review = action === 'accept' || action === 'reject'
    const receipt = job.receipt
    if (closed || (receipt && !review)) throw new ReceiptConflict()
    if (
      review &&
      (!receipt ||
        receipt.review ||
        !operator ||
        !decision ||
        decision.receiptId !== receipt.receiptId ||
        decision.withdrawalAt !== receipt.withdrawalAt ||
        job.status !== 'waiting_approval' ||
        job.attempts ||
        job.approvedAt)
    )
      throw new ReceiptConflict()
    if (action === 'approve' && parentState(job) !== 'ready')
      throw new Error('请等待父意图的任务全部成功后再审批。')
    const stopRunning = action === 'cancel' && job.status === 'running'
    const cascade =
      (action === 'cancel' || action === 'reject') && pending.includes(job.status)
        ? pendingDescendants(job)
        : new Set<Job>()
    const stage = () => {
      const transition = (status: string) => update(job, status, undefined, false)
      if (review && receipt && decision) {
        const outcome = action === 'accept' ? 'accepted' : 'rejected'
        // Replace the receipt so the shallow checkpoint can restore it on a failed write.
        job.receipt = {
          ...receipt,
          review: outcome,
          reviewer: operator,
          reviewedAt: Date.now(),
          note: decision.note,
        }
        event(job, 'receipt_' + outcome, { receiptId: receipt.receiptId, operator })
        job.feedback = action === 'accept'
        if (action === 'accept') transition('completed')
        else update(job, 'failed', '端侧执行结果未获认可，已停止后续任务，请人工核实处理。', false)
      } else if (action === 'approve' && job.status === 'waiting_approval') {
        job.approvedAt = Date.now()
        job.feedback = true
        event(job, 'approved')
        transition('queued')
      } else if (action === 'cancel' && pending.includes(job.status)) {
        job.feedback = needsReceipt(job)
        transition('cancelled')
      } else if (stopRunning) {
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        if (!cap || (cap.kind !== 'builtin' && !isReadTransport(cap)))
          throw new Error('请求已提交，无法保证外部操作撤销。')
        job.feedback = needsReceipt(job)
      } else if (action === 'pause' && job.status === 'queued') transition('paused')
      else if (action === 'resume' && job.status === 'paused') {
        job.feedback = true
        transition('queued')
      } else if (action === 'retry' && job.status === 'failed' && job.safe) {
        job.feedback = true
        event(job, 'retrying')
        if (job.approval) job.approvedAt = undefined
        transition(job.approval ? 'waiting_approval' : 'queued')
      } else throw new Error('当前任务状态或幂等配置不允许该操作。')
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
    if (stopRunning) workers.get(job.id)?.abort()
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
    if (job.status === 'verifying' && job.result !== undefined) update(job, 'completed')
    else if (['created', 'running'].includes(job.status)) {
      job.feedback = true
      if (job.status === 'running' && !job.safe && !job.sandbox)
        update(job, 'uncertain', '服务曾中断，请核实外部执行结果。')
      else
        update(
          job,
          job.approval && !job.approvedAt && parentState(job) === 'ready' ? 'waiting_approval' : 'queued',
        )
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
