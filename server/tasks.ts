import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Intent, Message, Session, State, Task } from '../shared.ts'
import { effectivePolicy, isWrite, type Plan } from './intent.ts'
import { callTool, prepare, ToolError, interpolate } from './tools.ts'
import {
  readInquiry as readRecord,
  unavailableInquiry,
  authorizedSource,
  inquiryScope,
} from './receiptInquiry.ts'
import { orderFlowOutcome, type DecisionAction } from '../execution.ts'
import { attemptOperation, canReportOrderReceipt, orderAttempts } from '../receiptHistory.ts'
import { requestLinks } from '../requestHistory.ts'
import { matchesTerm } from '../intentTerms.ts'
import { cardForTask } from '../cards.ts'
import {
  noKnowledgeMatch,
  agentAnswer,
  resolveAnswer,
  unconfirmedAnswer,
  type KnowledgePrompt,
  type KnowledgeSearch,
} from './knowledgeQuery.ts'
import { refundRefusal, blockedRefund } from './feeAuthorization.ts'
import { feeEvidence, serviceFeeText } from './feeEvidence.ts'
import { consultationKind } from './orderConsultation.ts'
import { inspectPlan, digest, orderAction } from './taskPlan.ts'
import { boundOperation, connectorWrite, checkOrderResult, orderNotice } from './orderConnector.ts'
import { mockResult } from './sandbox.ts'
import { resolveCapability } from './connections.ts'
import { useOrderReceipt } from './orderReply.ts'
import { isOrderWrite } from './orderWritePolicy.ts'
import { reviewedDispute, taskChoice, withdrawalChoices } from './withdrawalChoice.ts'
import { selectedIntents } from './turnResume.ts'
import { responseText } from './phrases.ts'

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
export const reconciliation = z.strictObject({
  withdrawalChoiceId: z.string().min(1).max(512).nullable().optional(),
  updatedAt: z.number().int().positive(),
  orderId: z.string().trim().min(1).max(128),
  outcome: z.enum(['executed', 'not_executed']),
  note: z.string().trim().min(1).max(500),
})
export class ReceiptConflict extends Error {
  constructor(message = '回执或任务状态已变化，请刷新后核实。') {
    super(message)
  }
}

export type RuntimeContext = {
  search?: KnowledgeSearch
  promptFilter?: () => KnowledgePrompt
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
  recordDecision?: (
    job: Task,
    action: DecisionAction,
    actor: { id?: string; name: string } | undefined,
    outcome: string,
    note?: string,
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
  inquiryScope?: string
  approvedAt?: number
  // Version actually reviewed for this job, never a projected warning.
  reviewedWithdrawal?: string
  approval?: boolean
  feedback?: boolean
  template?: string
  handoff?: string
  agentId?: string
  safe?: boolean
}
const pending = ['waiting_approval', 'queued', 'paused']
const active = ['queued', 'running', 'verifying']
export function sessionOrders(state: State, session: Session) {
  if (!session.simulation?.sandbox) return state.orders
  return (session.sandboxOrders ??= structuredClone(state.orders ?? []))
}

function builtin({ state, search, promptFilter }: RuntimeContext, session: Session, job: Job) {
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
    const note = agentAnswer(
      String(job.input.text),
      state.agents.find((a) => a.id === session.agentId)?.knowledge || '',
    )
    const fee = note ? feeEvidence(String(job.input.text), state.rules) : undefined
    if (
      note &&
      ((fee ? !fee.matches('', note) : serviceFeeText(note)) ||
        (promptFilter && promptFilter().filterCopies(note) !== note))
    )
      return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
    return { message: note || noKnowledgeMatch }
  }
  // Replace the private snapshot before a write so commitTask's shallow session
  // checkpoint can restore it without touching the workspace order book.
  if (job.sandbox && isWrite(id))
    session.sandboxOrders = structuredClone(session.sandboxOrders ?? state.orders ?? [])
  return orderAction(sessionOrders(state, session), job)
}

export function knowledgeSource(job: Job) {
  return job.capabilityId === 'knowledge.query' && job.status === 'completed'
    ? (job.result as { source?: import('../shared.ts').Message['source'] })?.source
    : undefined
}

// A flow can wait after lookup, or publish a receipt after a sibling job.
// Check the selected version again without rewriting the execution record.
export function deliveryJob(job: Job, { search, promptFilter }: RuntimeContext): Job {
  if (job.status !== 'completed') return job
  if (job.capabilityId !== 'knowledge.query') {
    // A knowledge flow can finish with a connector. Check both the rendered
    // message and its fallback, leaving the recorded tool response intact.
    if (job.input.intent !== 'knowledge.query' || !promptFilter) return job
    const { filterCopies } = promptFilter()
    const plain = job.template ? { ...job, template: undefined } : job
    const fallback = toolAnswer(plain)
    const paused = filterCopies(fallback) !== fallback
    if (job.template) {
      const text = toolAnswer(job)
      const includesPausedResult = paused && text.includes(fallback)
      if (!includesPausedResult && filterCopies(text) === text) return job
    }
    return paused ? { ...plain, result: { message: unconfirmedAnswer } } : plain
  }
  // Sandboxes use the same local knowledge index as live conversations.
  if (!search) return job
  const result = job.result as {
    message?: string
    documentEntityId?: string
    documentRevision?: string
    knowledgeNeedsReview?: boolean
  }
  if (result?.knowledgeNeedsReview) return job
  const { hit, needsReview } = resolveAnswer(search, String(job.input.text))
  if (
    needsReview ||
    result?.documentEntityId !== hit?.entityId ||
    result?.documentRevision !== hit?.liveRevision ||
    (hit && result?.message !== hit.passage && consultationKind(String(job.input.text)) === 'fee')
  )
    return { ...job, result: { message: unconfirmedAnswer, knowledgeNeedsReview: true } }
  // A fixed reply copied from a suspended article could otherwise be
  // attributed to a different, eligible article selected by the lookup.
  const note = !hit && typeof result?.message === 'string' && result.message
  const filter = (job.template || note) && promptFilter?.()
  if (
    filter &&
    ((note && filter.filterCopies(note) !== note) ||
      (job.template && filter.filterCopies(job.template) !== job.template))
  ) {
    if (hit) return { ...job, template: undefined }
    return { ...job, result: { message: unconfirmedAnswer, knowledgeNeedsReview: true } }
  }
  return job
}

export function toolAnswer(job: Job) {
  const notice = orderNotice(job)
  if (notice) return notice
  if (job.receipt) {
    if (job.receipt.review === 'rejected') return '端侧执行结果未获认可，请联系人工核实。'
    if (job.receipt.review === 'accepted') return '端侧执行结果已由人工核实。'
    return '已收到端侧执行回执，待人工核实，请勿重复提交。'
  }
  if (job.status === 'uncertain') return '外部操作的结果尚未确认，请联系人工核实，暂勿重复提交。'
  if (job.status === 'failed') return job.error || '操作未成功。'
  if (job.status === 'cancelled') {
    if (job.capabilityId === 'order.cancel' && !job.attempts && job.input.orderId)
      return '订单 ' + job.input.orderId + ' 的取消申请已撤销，未执行取消操作。'
    return '已撤销待执行任务。'
  }
  if (job.status === 'paused') return '任务已暂停。'
  if (job.status === 'waiting_approval') return '该操作需人工审批，尚未执行。'
  if (job.status !== 'completed') return '任务已加入执行队列。'
  const result = job.result as { message?: string; text?: string; knowledgeNeedsReview?: boolean }
  // This also applies to delayed approval receipts. A fixed flow template
  // must not reproduce a policy that the operator paused.
  if (job.capabilityId === 'knowledge.query' && result?.knowledgeNeedsReview) return unconfirmedAnswer
  const value =
    typeof result === 'string'
      ? result
      : Array.isArray(result)
        ? result.find((r) => r?.type === 'text')?.text
        : (result?.message ?? result?.text)
  // Preserve the full response in trace and task details. Only verified plain
  // text belongs in a customer message and in the speech synthesis queue.
  const text = typeof value === 'string' && value.trim() && !/^\s*[{[<]/.test(value) ? value : '操作已完成。'
  if (
    job.template &&
    !useOrderReceipt(job.orderOperation ?? job.capabilityId, job.input.intent, job.template)
  ) {
    try {
      return interpolate(job.template, { ...job.input, result: text })
    } catch {
      /* A missing reply variable should not turn a completed task into a failed action. */
    }
  }
  return text.slice(0, 3000)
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
  const originalJournal = state.tasks
  const offsetFromEnd = new WeakMap<Job, number>()
  const applications = new Map<string, Job[]>()
  const positions = new Map<string, number>()
  const gaps = new Set<string>()
  function applicationKey(job: Job) {
    return JSON.stringify([job.sessionId, attemptOperation(job), job.input.orderId])
  }
  function receiptJobs(session: Session): readonly Task[] {
    // Jobs are prepended. Their offsets from the end stay constant.
    // In the ordinary case only check this session's indexed entries.
    // Duplicate IDs, removed or replaced jobs require full validation.
    const rows = applications.get(session.id) ?? []
    const journal = state.tasks
    if (
      journal !== originalJournal ||
      byId.size !== journal.length ||
      rows.some((job) => journal.at(-offsetFromEnd.get(job)!) !== job)
    )
      return journal
    return rows
  }
  const receipts = new Map<string, Job>()
  const group = new Map<string, Job[]>()
  const intents = new Map<string, Intent>()
  const open = new Map<string, Set<Job>>()
  const children = new Map<string, Job[]>()
  const workers = new Map<string, AbortController>()
  // A worker may still be in a cancellable simulation delay. Only crossing
  // the external transport boundary makes a withdrawal uncertain.
  const outbound = new Set<string>()
  const observers = new Map<Job, (failure?: Error) => void>()
  const deferred = new WeakMap<NonNullable<Session['pendingReply']>, Set<Job>>()
  const ready = new Set<Job>()
  const starters = new Map<string, Set<Job>>()
  const timers = new Map<Job, NodeJS.Timeout>()
  let scheduled = false
  let closed = false

  function indexJob(job: Job) {
    byId.set(job.id, job)
    if (attemptOperation(job)) {
      offsetFromEnd.set(job, byId.size)
      const rows = applications.get(job.sessionId) ?? []
      rows.push(job)
      applications.set(job.sessionId, rows)
      const key = applicationKey(job)
      positions.set(key, (positions.get(key) ?? 0) + 1)
    }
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
    ready.delete(job)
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
    const input = session.messages.findLast((m) => m.role === 'user' && m.id === turnId)
    if (!input) return ''
    // A continuation owns the reply but the lookup stays on its original
    // turn. One displayed citation cannot authorize several distinct quotes.
    const continued =
      input.caseInfo?.continuedFrom !== undefined || input.caseInfo?.continuedIntentIds !== undefined
    const candidates = continued ? selectedIntents(session, input) : session.intents
    let job: Job | undefined
    for (let i = candidates.length - 1; i >= 0; i--) {
      const item = candidates[i]
      if (!continued && item.messageId !== turnId) continue
      const last = group.get(item.id)?.at(-1)
      const cited = last && knowledgeSource(last)
      if (!last || !cited) continue
      if (job || last.sessionId !== session.id || (last.agentId && last.agentId !== session.agentId))
        return ''
      if (cited.scope !== source.scope || cited.title !== source.title) return ''
      job = last
      if (!continued) break
    }
    if (!job) return ''
    const quoted = toolAnswer(job)
    if (
      continued &&
      (candidates.length === 1 ? text !== quoted : !('\n' + text + '\n').includes('\n' + quoted + '\n'))
    )
      return ''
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
    return text.includes(quoted) ? prompt.filterCopies(text.replace(quoted, '').trim()) : ''
  }

  function inquiryTask(session: Session, intent: Intent, operation: string) {
    return group
      .get(intent.id)
      ?.find(
        (j) =>
          j.sessionId === session.id &&
          !!j.sandbox === !!session.simulation?.sandbox &&
          (!j.agentId || j.agentId === session.agentId) &&
          (j.capabilityId === operation || j.orderOperation === operation) &&
          j.input.orderId === intent.entities.orderId,
      )
  }

  // A sibling tool or a DSL wait may yield while the read policy changes.
  // Snapshot the same grant as an approval, without creating a second job.
  function inquiryGrant(session: Session, intent: Intent) {
    const cap = state.capabilities.find((c) => c.id === 'order.query')
    return cap && digest(state, session, intent, cap) + inquiryScope(state, session, intent, inquiryTask)
  }

  function readInquiry(session: Session, intent: Intent, approved = false, grant?: string, clause?: string) {
    if (grant && grant !== inquiryGrant(session, intent)) {
      intent.inquiryResult = 'unavailable'
      intent.reason = '订单查询配置已变更，请重新查询。'
      return unavailableInquiry
    }
    const message = readRecord(state, session, intent, receiptJobs(session), receiptText, approved, clause)
    emit(
      'intent.inquiry_resolved',
      session.id,
      {
        inquiryFor: intent.inquiryFor,
        inquiryResult: intent.inquiryResult,
        ...(intent.inquiryIntentId && {
          inquiryIntentId: intent.inquiryIntentId,
          inquiryTaskId: intent.inquiryTaskId,
        }),
      },
      undefined,
      intent.id,
    )
    return message
  }

  function refundBlock(job: Job) {
    if (
      job.attempts ||
      job.sandbox ||
      job.receipt ||
      job.withdrawalRequest ||
      attemptOperation(job) !== 'order.refund' ||
      job.status !== 'waiting_approval'
    )
      return
    const session = sessions.get(job.sessionId),
      owner = intents.get(job.intentId)
    if (session && owner && owner.entities.orderId === job.input.orderId)
      return refundRefusal(state, session, owner)
  }

  function receiptText(job: Job) {
    if (refundBlock(job)) return blockedRefund(String(job.input.orderId))
    const label = intents.get(job.intentId)?.feeDecision && job.input.orderId
    const text = toolAnswer(job)
    const answer = label && !text.includes(String(label)) ? '订单 ' + label + ' · ' + text : text
    if (!job.reconciliation && !(job.orderOperation && job.status === 'uncertain')) return answer
    const flow = orderFlowOutcome(group.get(job.intentId) ?? [], job.intentId, job.sessionId)
    return flow?.task.id === job.id && flow.cancelled.length
      ? answer + '后续步骤已停止，不会自动执行。'
      : answer
  }

  function appendReceipt(session: Session, job: Job) {
    const current = deliveryJob(job, ctx)
    session.updatedAt = Date.now()
    session.messages.push({
      id: randomUUID(),
      role: 'system',
      turnId: intents.get(job.intentId)?.messageId,
      text: receiptText(current),
      ...(current.orderOperation && current.status === 'uncertain' && { outcome: 'uncertain' as const }),
      ...(current.reconciliation && { outcome: current.reconciliation.outcome }),
      createdAt: session.updatedAt,
      card: current.reconciliation ? undefined : cardForTask(state, current),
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
      if (streamed?.includes(receiptText(deliveryJob(job, ctx)))) continue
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

  function summarize(intent: Intent, siblings: Job[], sessionId: string) {
    const review = siblings.some((j) => j.reconciliation || (j.orderOperation && j.status === 'uncertain'))
      ? orderFlowOutcome(siblings, intent.id, sessionId)
      : undefined
    if (review?.outcome === 'uncertain') {
      intent.status = 'uncertain'
      intent.reason = '外部订单操作尚待核实。'
      return
    }
    if (review?.outcome === 'executed' && review.cancelled.length) {
      intent.status = 'partial'
      intent.reason = '订单操作已执行，后续步骤已停止。'
      return
    }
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
    if (intent) summarize(intent, group.get(intent.id)!, job.sessionId)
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
      const reply = session.pendingReply
      const siblings = group.get(job.intentId)!
      const ownTurn = reply && reply.turnId === intent?.messageId
      if (!job.receipt) {
        const reported = siblings.find((t) => t.status !== 'completed') ?? siblings.at(-1)
        const deliversHandoff = status === 'completed' && job.handoff !== undefined
        if (ownTurn && reported === job && !deliversHandoff) {
          const jobs = deferred.get(reply) ?? new Set<Job>()
          jobs.add(job)
          deferred.set(reply, jobs)
        } else appendReceipt(session, job)
      }
      // The live turn will announce a transfer itself. After an approval
      // the final worker owns it, in the same commit as the actual receipt.
      if (
        !ownTurn &&
        job.handoff !== undefined &&
        status === 'completed' &&
        session.status === 'active' &&
        intent?.status === 'completed' &&
        siblings.at(-1) === job &&
        !siblings.some((t) => t.receipt?.withdrawalAt || t.withdrawalRequest)
      ) {
        const agent = state.agents.find((a) => a.id === session.agentId)
        session.status = 'human'
        session.updatedAt = Date.now()
        session.messages.push({
          id: randomUUID(),
          role: 'system',
          turnId: intent.messageId,
          text: job.handoff || (agent ? responseText(agent, session, 'handoff') : '已转交人工客服。'),
          createdAt: session.updatedAt,
        })
        emit('session.handoff', session.id, {}, job.id, intent.id)
      }
      job.feedback = false
    }
  }

  function afterCommit(job: Job) {
    ctx.onTaskCommitted?.(job)
    syncOpen(job)
    schedule(job)
    if (['completed', 'failed', 'cancelled', 'uncertain'].includes(job.status)) {
      for (const child of children.get(job.id) ?? []) schedule(child)
    }
    observers.get(job)?.()
  }

  function create(session: Session, plan: Plan, text: string): Job[] {
    const jobs: Job[] = []
    if (!plan.calls.length) return jobs
    intents.set(plan.intent.id, plan.intent)
    const parentId = plan.intent.parentIntentId
    const parent = parentId && intents.get(parentId)
    const predecessor =
      parent && parent.messageId === plan.intent.messageId ? group.get(parent.id)?.at(-1) : undefined
    for (const step of plan.calls) {
      const cap = state.capabilities.find((c) => c.id === step.id)!
      const input = {
        text,
        intent: plan.intent.type,
        ...plan.intent.entities,
        ...(plan.intent.batchExpansion && {
          batchGroupId: plan.intent.batchExpansion.groupId,
          resolvedClause: plan.intent.batchExpansion.resolvedClause,
        }),
      }
      const job: Job = {
        id: randomUUID(),
        sessionId: session.id,
        ...(session.simulation?.sandbox && { sandbox: true }),
        intentId: plan.intent.id,
        agentId: session.agentId,
        status: 'created',
        capabilityId: cap.id,
        ...(plan.externalOrder?.id === cap.id && { orderOperation: plan.externalOrder.operation }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        input,
        dependsOn: jobs.at(-1)?.id ?? (predecessor?.sessionId === session.id ? predecessor.id : undefined),
        waitMs: step.waitMs,
        approval: step.approval,
        fingerprint: digest(state, session, plan.intent, cap),
        ...(plan.intent.inquiryFor && {
          inquiryScope: inquiryScope(state, session, plan.intent, inquiryTask, text),
        }),
        safe: cap.kind === 'builtin' || (cap.kind === 'http' && cap.method === 'GET') || !!cap.idempotent,
      }
      jobs.push(job)
    }
    jobs[plan.replyStep ?? jobs.length - 1].template = plan.reply
    if (plan.handoff !== undefined) jobs.at(-1)!.handoff = plan.handoff
    const attempt = jobs.find(attemptOperation)
    if (!attempt && plan.intent.entities.orderId && !plan.intent.inquiryFor && plan.intent.risk === 'high')
      plan.intent.orderAttemptAbsent = true
    const { messageId, ruleId } = plan.intent
    if (attempt && messageId && ruleId) {
      const source = session.messages.findLast((m) => m.id === messageId)
      const operation = attemptOperation(attempt)!
      // Only persist the configured labels actually used for an alias.
      // A later reassignment of that label cannot redefine this application.
      const inputs =
        operation === plan.intent.type
          ? undefined
          : requestLinks(session, plan.intent)?.map(({ message }) => message.text.toLowerCase())
      const aliasTerms =
        inputs &&
        state.rules
          .find((r) => r.id === ruleId)
          ?.keywords.map((k) => k.trim().toLowerCase())
          .filter((word) => inputs.some((input) => matchesTerm(input, word)))
      plan.intent.orderAttempt = {
        ordinal: (positions.get(applicationKey(attempt)) ?? 0) + 1,
        taskId: attempt.id,
        operation,
        capabilityId: attempt.capabilityId,
        ruleId,
        messageId,
        ...(aliasTerms?.length && { aliasTerms }),
        ...(source?.text.trim() === text.trim() && { completeInput: true }),
      }
      if (gaps.has(applicationKey(attempt))) plan.intent.orderHistoryGap = true
    }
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
                prepare(resolveCapability(state, cap), job.input, job.orderOperation ?? null)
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
      delete plan.intent.orderAttempt
      delete plan.intent.orderAttemptAbsent
      group.delete(plan.intent.id)
      intents.delete(plan.intent.id)
      if (!ctx.commitTask) throw error
      plan.intent.status = 'failed'
      plan.intent.reason = '任务保存失败，任务未执行，请重新发起请求。'
      emit('planning.failed', session.id, { reason: plan.intent.reason }, undefined, plan.intent.id)
      return []
    }
    for (const job of jobs) indexJob(job)
    for (const job of jobs) afterCommit(job)
    return jobs
  }

  function ownsAttempt(job: Job, owner: Intent, session: Session) {
    if (owner.orderAttemptAbsent) return false
    // Legacy jobs may be missing both the durable application link and
    // their dependency edges. Never choose between two competing writes.
    if (!owner.orderAttempt)
      return !group.get(owner.id)?.some((sibling) => sibling !== job && attemptOperation(sibling))
    return !!orderAttempts(session, receiptJobs(session), {
      operation: owner.orderAttempt.operation,
      orderId: owner.entities.orderId,
    })?.some((row) => row.owner === owner && row.task === job)
  }

  function dispatchPlan(job: Job) {
    const session = sessions.get(job.sessionId)
    const intent = intents.get(job.intentId)
    const checked = inspectPlan(state, session, intent, job, ctx.search)
    if (typeof checked === 'string') {
      persist(job, () => {
        update(job, 'failed', checked)
        ctx.recordDecision?.(job, 'fail', undefined, 'plan_rejected', checked)
      })
      afterCommit(job)
      return
    }
    const { cap, policy, external } = checked
    const mutation = external ?? attemptOperation(job)
    if (mutation && hasUnverifiedLookup(job)) {
      persist(job, () => {
        update(job, 'failed', '前置订单查询缺少服务端核实记录，本次未执行变更。')
        ctx.recordDecision?.(job, 'fail', undefined, 'plan_rejected', '前置订单查询缺少服务端核实记录，本次未执行变更。')
      })
      afterCommit(job)
      return
    }
    if (mutation && intent && !ownsAttempt(job, intent, checked.session)) {
      persist(job, () => {
        update(job, 'failed', '原申请与订单任务的关联已失效，请核实后重新申请。')
        ctx.recordDecision?.(job, 'fail', undefined, 'plan_rejected', '原申请与订单任务的关联已失效，请核实后重新申请。')
      })
      afterCommit(job)
      return
    }
    // Approval may predate a DSL wait, a retry, a restart, or simulated
    // transport latency. Recheck the journal at the last boundary before
    // a write. Never infer that an already sent request was cancelled.
    if (mutation && !job.sandbox && !job.receipt && !job.withdrawalRequest) {
      const current = withdrawalChoices(checked.session).get(job.intentId)
      const warning = current?.withdrawalChoice
      // A manual dispute can open and close within one transport delay.
      // Its retained version still distinguishes a fresh employee decision
      // from a grant that predates both messages.
      const version = current?.withdrawalChoiceVersion
      const retained = version?.startsWith('retained:') ? version.slice('retained:'.length) : undefined
      if (
        (warning?.human || warning?.unrecognized || retained || job.reviewedWithdrawal) &&
        version !== job.reviewedWithdrawal
      ) {
        persist(job, () => invalidateApproval(job, warning?.messageId ?? retained))
        afterCommit(job)
        return
      }
    }
    if (external) job.orderOperation = external
    if (
      !job.approvedAt &&
      (job.approval ||
        policy.approval === 'all' ||
        cap.risk !== 'low' ||
        isWrite(cap.id) ||
        cap.kind === 'mcp' ||
        cap.kind === 'a2a' ||
        (cap.kind === 'http' && cap.method !== 'GET'))
    ) {
      job.approval = true
      update(job, 'waiting_approval')
      return
    }
    return checked
  }

  async function run(job: Job) {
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
    let completing = false
    const attempt = job.attempts + 1
    const start = () => {
      job.attempts = attempt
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
      if (cap.kind === 'builtin' || sandbox) {
        // Local side effects, verification, successor handoff and the customer
        // receipt share a single rollback boundary, even after simulated latency.
        persist(job, () => {
          if (synchronous) start()
          if (sandbox && cap.kind !== 'builtin') {
            // Manual retries and recovery must validate the template again,
            // but never enter the credential vault or transport.
            prepare(resolved, job.input, job.orderOperation ?? null)
            job.result = mockResult(sandbox, cap, job.input, job.orderOperation ?? null)
          } else if (cap.id === 'order.query' && intents.get(job.intentId)?.inquiryFor) {
            const intent = intents.get(job.intentId)!
            if (
              job.input.intent !== intent.type ||
              job.input.orderId !== intent.entities.orderId ||
              job.input.address !== intent.entities.address ||
              typeof job.input.text !== 'string' ||
              (job.inquiryScope &&
                job.inquiryScope !== inquiryScope(state, session, intent, inquiryTask, job.input.text))
            )
              throw new ToolError(unavailableInquiry)
            const message = readInquiry(session, intent, !!job.approvedAt, undefined, job.input.text)
            if (intent.inquiryResult === 'unavailable') throw new ToolError(unavailableInquiry)
            job.result = { message, inquiryResult: intent.inquiryResult }
          } else job.result = builtin(ctx, session, job)
          completing = true
          update(job, 'verifying', undefined, false)
          update(job, 'completed', undefined, false)
          ctx.recordDecision?.(job, 'complete', undefined, 'completed')
        })
      } else {
        const connection = cap.connectionId
          ? state.connections?.find((c) => c.id === cap.connectionId)
          : undefined
        const token = resolved.secret ? ctx.decrypt(resolved.secret) : ''
        outbound.add(job.id)
        const result = await callTool(
          resolved,
          job.input,
          job.id,
          token,
          signal,
          connection,
          undefined,
          job.orderOperation ?? null,
        )
        if (closed) return
        if (result === undefined) throw new ToolError('外部接口没有返回结果', true)
        completing = true
        persist(job, () => {
          job.result = result
          update(job, 'verifying', undefined, false)
        })
        persist(job, () => {
          update(job, 'completed', undefined, false)
          ctx.recordDecision?.(job, 'complete', undefined, 'completed')
        })
      }
    } catch (err) {
      if (closed) return
      const error = err instanceof ToolError ? err : new ToolError('能力执行失败')
      const dispatched = outbound.has(job.id)
      // Provider idempotence is not evidence that a mutation failed.
      // Never re-send an order while its outcome is unresolved.
      const uncertain =
        dispatched && (!job.safe || !!job.orderOperation) && (signal.aborted || error.uncertain)
      if (job.orderOperation && dispatched && (uncertain || completing)) {
        holdOrder(
          job,
          completing
            ? '外部操作结果未能保存，请人工核实，暂勿重复提交。'
            : signal.aborted
              ? '执行超时'
              : error.message,
        )
        return
      }
      persist(job, () => {
        // The failed attempt still counts, but the rolled-back dispatch must
        // never remain queued for a different session's next transaction.
        job.attempts = attempt
        if (completing) {
          if (dispatched) update(job, 'uncertain', '外部操作结果未能保存，请人工核实，暂勿重复提交。', false)
          else update(job, 'failed', '执行结果写入失败，本地操作已回滚，请重试。', false)
        } else if (controller.signal.aborted && !uncertain) update(job, 'cancelled', undefined, false)
        else if (
          !uncertain &&
          job.safe &&
          !job.withdrawalRequest &&
          (signal.aborted || error.transient) &&
          attempt <= policy.retries
        ) {
          job.due = Date.now() + 200 * 2 ** (attempt - 1)
          event(job, 'retrying')
          update(job, 'queued', undefined, false)
        } else
          update(job, uncertain ? 'uncertain' : 'failed', signal.aborted ? '执行超时' : error.message, false)
        ctx.recordDecision?.(
          job,
          job.status === 'uncertain' ? 'uncertain' : 'fail',
          undefined,
          job.status === 'queued' ? 'retry_scheduled' : job.status,
          job.error,
        )
      })
    } finally {
      outbound.delete(job.id)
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
      for (const job of ready) {
        if (workers.size >= effectivePolicy(state, job.agentId || '').maxConcurrent) break
        if (aheadOfTurn(job)) continue
        ready.delete(job)
        void run(job).catch((cause) => {
          // Even recording the failure can fail on an unavailable disk. Leave
          // recovery to the last durable checkpoint, never replay a remote call here.
          const error = new Error('无法保存任务状态，请检查工作空间存储', { cause })
          console.error(error)
          observers.get(job)?.(error)
        })
      }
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

  function hasUnverifiedLookup(job: Job) {
    const siblings = group.get(job.intentId) ?? []
    return siblings.some(
      (t) =>
        t.receipt &&
        t.capabilityId === 'order.query' &&
        !canReportOrderReceipt(t, intents.get(job.intentId), siblings),
    )
  }

  function reportAllowed(job: Job) {
    const owner = intents.get(job.intentId)
    const session = sessions.get(job.sessionId)
    if (!owner || !session || !canReportOrderReceipt(job, owner, group.get(job.intentId) ?? [])) return false
    if (!attemptOperation(job) && owner.orderAttempt?.taskId !== job.id) return true
    return !hasUnverifiedLookup(job) && ownsAttempt(job, owner, session)
  }

  function reportReceipt(
    target: { session: Session; turnId: string; capabilityId: string } | { id: string; operator: string; operatorId?: string },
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
    if (closed || !reportAllowed(job)) throw new ReceiptConflict()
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
      ctx.recordDecision?.(
        job,
        'receipt',
        operator ? { name: operator, ...('operatorId' in target && target.operatorId && { id: target.operatorId }) } : { name: source },
        'reported',
        input.receiptId,
      )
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

  // A lost acknowledgement closes the dependency chain in the very same
  // transaction. In particular an already approved suffix must never wake up
  // on a later positive review, including after a process restart.
  function holdOrder(job: Job, error: string) {
    const cascade = pendingDescendants(job)
    commitCascade(job, cascade, () => {
      cancelDescendants(cascade)
      job.feedback = true
      delete job.result
      update(job, 'uncertain', error, false)
      ctx.recordDecision?.(job, 'uncertain', undefined, 'uncertain', error)
    })
    afterCommit(job)
    for (const child of cascade) afterCommit(child)
  }

  // An external ledger check closes the original attempt. It cannot
  // authorize another call, a dependent action or a deferred transfer.
  function reconcile(id: string, operator: string, input: z.infer<typeof reconciliation>, operatorId?: string) {
    const job = byId.get(id)
    const session = job && sessions.get(job.sessionId)
    const intent = job && intents.get(job.intentId)
    if (
      closed ||
      !job ||
      !session ||
      !intent ||
      !operator ||
      job.sandbox ||
      job.receipt ||
      job.reconciliation ||
      !job.orderOperation ||
      !job.attempts ||
      job.status !== 'uncertain' ||
      job.updatedAt !== input.updatedAt ||
      job.input.orderId !== input.orderId ||
      intent.entities.orderId !== input.orderId ||
      !session.intents.includes(intent) ||
      session.simulation?.sandbox ||
      job.agentId !== session.agentId
    )
      throw new ReceiptConflict()
    const choice = taskChoice(session, job)
    if (
      (choice?.withdrawalChoice?.human || input.withdrawalChoiceId !== undefined) &&
      (choice?.withdrawalChoiceVersion ?? null) !== input.withdrawalChoiceId
    )
      throw new ReceiptConflict()
    const cascade = pendingDescendants(job)
    commitCascade(job, cascade, () => {
      cancelDescendants(cascade)
      const { note, outcome } = input
      const humanWithdrawal = reviewedDispute(session, choice)
      job.reconciliation = {
        outcome,
        reviewer: operator,
        reviewedAt: Date.now(),
        note,
        reason: job.error ?? '',
        ...(humanWithdrawal && { humanWithdrawal }),
      }
      job.feedback = false
      job.safe = false
      event(job, 'reconciled', {
        outcome,
        operator,
        ...(input.withdrawalChoiceId && { reviewedWithdrawal: input.withdrawalChoiceId }),
      })
      ctx.recordDecision?.(job, 'reconcile', { name: operator, ...(operatorId && { id: operatorId }) }, outcome, note)
      if (outcome === 'executed') update(job, 'completed', undefined, false)
      else update(job, 'failed', '经人工核实，外部操作未执行。', false)
      appendReceipt(session, job)
    })
    afterCommit(job)
    for (const child of cascade) afterCommit(child)
  }

  function task(
    id: string,
    action: 'approve' | 'cancel' | 'pause' | 'resume' | 'retry' | 'accept' | 'reject',
    operator?: string,
    decision?: z.infer<typeof receiptDecision>,
    reviewedWithdrawal?: string,
    operatorId?: string,
  ) {
    const job = byId.get(id)
    if (!job) throw new Error('未找到任务')
    const review = action === 'accept' || action === 'reject'
    const receipt = job.receipt
    if (closed || (receipt && !review)) throw new ReceiptConflict()
    if (action === 'accept' && !reportAllowed(job)) throw new ReceiptConflict()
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
    // Reject before staging an approval or handing the task to a worker.
    // A current review acknowledges the old dispute, never a later refusal.
    const refused = (action === 'approve' || action === 'cancel') && refundBlock(job)
    if (refused && action === 'approve')
      throw new ReceiptConflict('客户已要求撤回退款，原申请不会执行。请核对原话并取消待办。')
    const stopRunning = action === 'cancel' && job.status === 'running'
    const cascade =
      (action === 'cancel' || action === 'reject') && pending.includes(job.status)
        ? pendingDescendants(job)
        : new Set<Job>()
    const stage = () => {
      const transition = (status: string) => update(job, status, undefined, false)
      if (action === 'approve' || action === 'resume' || action === 'retry') {
        if (reviewedWithdrawal) job.reviewedWithdrawal = reviewedWithdrawal
        else if (action !== 'resume' || !job.reviewedWithdrawal?.startsWith('retained:'))
          delete job.reviewedWithdrawal
      }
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
        if (refused) job.withdrawalRequest = refused
        job.feedback = needsReceipt(job)
        transition('cancelled')
      } else if (stopRunning) {
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        if (!cap || (cap.kind !== 'builtin' && !(cap.kind === 'http' && cap.method === 'GET')))
          throw new Error('请求已提交，无法保证外部操作撤销。')
        job.feedback = needsReceipt(job)
      } else if (action === 'pause' && job.status === 'queued') transition('paused')
      else if (action === 'resume' && job.status === 'paused') {
        job.feedback = true
        transition('queued')
      } else if (
        action === 'retry' &&
        job.status === 'failed' &&
        job.safe &&
        !job.reconciliation &&
        !job.withdrawalRequest
      ) {
        job.feedback = true
        event(job, 'retrying')
        if (job.approval) job.approvedAt = undefined
        transition(job.approval ? 'waiting_approval' : 'queued')
      } else throw new Error('当前任务状态或幂等配置不允许该操作。')
      cancelDescendants(cascade)
      ctx.recordDecision?.(
        job,
        action,
        operator ? { name: operator, ...(operatorId && { id: operatorId }) } : undefined,
        review ? (action === 'accept' ? 'accepted' : 'rejected') : action === 'approve' ? 'approved' : job.status,
        decision?.note,
      )
      if (operator)
        emit(
          'task.control',
          job.sessionId,
          {
            action,
            operator,
            ...(reviewedWithdrawal && { reviewedWithdrawal }),
            ...(job.sandbox && { sandbox: true }),
          },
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

  function withdrawalSource(session: Session, messageId?: string) {
    if (!messageId || session.simulation?.sandbox) return
    const source = session.messages.findLast((m) => m.id === messageId)
    if (source?.role === 'user') return { messageId, at: source.createdAt }
  }

  // Once a write crossed the transport boundary, record the customer's
  // request without inventing a cancellation or replacing its receipt.
  function unavailable(job: Job, request: Task['withdrawalRequest']) {
    if (!request || !job.orderOperation) return event(job, 'cancellation_unavailable')
    if (job.withdrawalRequest?.messageId === request.messageId) return
    const cascade = pendingDescendants(job)
    commitCascade(job, cascade, () => {
      job.withdrawalRequest = request
      // Invalidate a reconciliation already open, even on a clock tie.
      job.updatedAt = Math.max(job.updatedAt + 1, Date.now())
      event(job, 'cancellation_unavailable', { messageId: request.messageId })
      cancelDescendants(cascade)
    })
    for (const child of cascade) afterCommit(child)
  }

  function recordWithdrawal(session: Session, intentId: string, messageId: string) {
    const owner = intents.get(intentId)
    if (!owner || !session.intents.includes(owner)) return
    const job = inquiryTask(session, owner, owner.orderAttempt?.operation ?? owner.type)
    if (
      job &&
      (job.status === 'uncertain' || (job.status === 'failed' && job.safe)) &&
      job.orderOperation &&
      !job.sandbox &&
      !job.reconciliation &&
      !job.receipt
    )
      unavailable(job, withdrawalSource(session, messageId))
  }

  function stopPending(job: Job, source: Task['withdrawalRequest']) {
    if (source && !job.sandbox && attemptOperation(job)) job.withdrawalRequest = source
    job.feedback = false
    update(job, 'cancelled', undefined, false)
  }

  function invalidateApproval(job: Job, messageId?: string, preservePause = false) {
    job.approval = true
    delete job.approvedAt
    delete job.reviewedWithdrawal
    event(job, 'approval_invalidated', { messageId })
    update(job, preservePause && job.status === 'paused' ? 'paused' : 'waiting_approval', undefined, false)
  }

  // Build a synchronous unit of work for the input writer. No scheduler,
  // listener or worker may see staged changes until the receipt commits.
  function receiptWithdrawal(session: Session) {
    const jobs = open.get(session.id)
    if (!jobs?.size || session.simulation?.sandbox) return
    const candidates = Array.from(jobs).reverse()
    if (!candidates.some(attemptOperation)) return
    let staged: Job[] = []
    return {
      candidates,
      stage(only: ReadonlySet<string>, messageId: string) {
        const source = withdrawalSource(session, messageId)
        if (!source || !only.size) return
        const selected = candidates.filter((j) => only.has(j.intentId))
        if (
          !selected.length ||
          selected.some(
            (j) => !pending.includes(j.status) || j.receipt || j.attempts || j.sandbox || j.reconciliation,
          )
        )
          return
        const writes = new Set(selected.filter(attemptOperation).map((j) => j.intentId))
        if (writes.size !== only.size) return
        for (const job of selected) stopPending(job, source)
        staged = selected
        return writes
      },
      // A customer keeping a disputed application resolves the question,
      // never the employee approval. Clear the old grant before the new
      // journal version can conceal the warning from the dispatch guard.
      review(messageId: string, retained: readonly { intentId: string }[], veto?: string) {
        if (!retained.length && !veto) return
        for (const job of candidates) {
          if (
            (job.status !== 'queued' && job.status !== 'paused') ||
            job.receipt ||
            job.attempts ||
            job.reconciliation ||
            job.withdrawalRequest ||
            job.sandbox ||
            !attemptOperation(job)
          )
            continue
          const blocked = job.intentId === veto && attemptOperation(job) === 'order.refund'
          if (!blocked && !retained.some((r) => r.intentId === job.intentId)) continue
          const owner = intents.get(job.intentId)
          if (!owner || owner.entities.orderId !== job.input.orderId || !ownsAttempt(job, owner, session))
            continue
          if (blocked && refundRefusal(state, session, owner)?.messageId !== messageId) continue
          invalidateApproval(job, messageId, !blocked)
          staged.push(job)
        }
      },
      finish() {
        staged.forEach(afterCommit)
      },
    }
  }

  function revoke(session: Session, all: boolean, only?: ReadonlySet<string>, messageId?: string) {
    const source = withdrawalSource(session, messageId)
    // An explicit refusal targets only the specified intents, even if none
    // match. General corrections act on the last turn and a stop on all work.
    const candidates = Array.from(open.get(session.id) ?? []).reverse()
    const cancelPending = (job: Job) => stopPending(job, source)
    // One customer decision can target one or more approvals and their
    // pending DSL steps. Persist all of them before notifying any
    // observer. Running workers and receipts retain their own protocol.
    if (source && only?.size && !all && candidates.length > 1) {
      const selected = candidates.filter((j) => only.has(j.intentId))
      if (selected.length > 1 && selected.every((j) => pending.includes(j.status) && !j.receipt)) {
        const [first, ...rest] = selected
        commitCascade(first, new Set(rest), () => selected.forEach(cancelPending))
        selected.forEach(afterCommit)
        return { reported: false, inFlight: false }
      }
    }
    let reported = false
    let inFlight = false
    const message = (job: Task) => intents.get(job.intentId)?.messageId
    for (const job of candidates) {
      if (!all && (only ? !only.has(job.intentId) : message(job) !== message(candidates[0]))) continue
      const request = source && !job.sandbox && attemptOperation(job) ? source : undefined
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
          if (request) job.withdrawalRequest = request
          job.receipt = { ...previous, withdrawalAt }
          job.updatedAt = withdrawalAt
          event(job, 'receipt_withdrawal_requested')
          cancelDescendants(cascade)
        })
        for (const child of cascade) afterCommit(child)
      } else if (job.status === 'running') {
        const worker = workers.get(job.id)
        if (worker && !outbound.has(job.id)) {
          job.feedback = false
          worker.abort()
          continue
        }
        inFlight = true
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        if (cap?.kind === 'builtin' || (cap?.kind === 'http' && cap.method === 'GET')) worker?.abort()
        else unavailable(job, request)
      } else if (pending.includes(job.status)) {
        // A customer correction or emergency stop gets its own chat reply.
        persist(job, () => cancelPending(job))
        afterCommit(job)
      }
    }
    return { reported, inFlight }
  }

  for (const s of sessions.values()) for (const i of s.intents) intents.set(i.id, i)
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    const job = state.tasks[i]
    const siblings = group.get(job.intentId) || []
    siblings.push(job)
    group.set(job.intentId, siblings)
    indexJob(job)
  }
  // A retained creation event can disprove the completeness of an old
  // journal, even if both the task and intent were removed. Never require
  // a retained event to authorize a read, or infer a result from it.
  if (state.events?.length) {
    const caps = new Map(state.capabilities.map((c) => [c.id, c]))
    const bindings = new Map<string, Set<string>>()
    for (const rule of state.rules) {
      if (!rule.enabled || !isOrderWrite(rule.type)) continue
      const choices = bindings.get(rule.capabilityId) ?? new Set<string>()
      choices.add(rule.type)
      bindings.set(rule.capabilityId, choices)
    }
    for (const entry of state.events) {
      if (
        entry.type !== 'execution.created' ||
        !entry.taskId ||
        !entry.intentId ||
        !sessions.has(entry.sessionId) ||
        entry.data.sandbox
      )
        continue
      const input = entry.data.input as { orderId?: string; intent?: string } | undefined
      const id = entry.data.capabilityId
      if (!input?.orderId || typeof id !== 'string') continue
      const saved = byId.get(entry.taskId)
      const cap = caps.get(id)
      const choices = bindings.get(id)
      const operation = isOrderWrite(id)
        ? id
        : ((cap && connectorWrite(cap, input.intent)) ??
          (!saved && choices?.size === 1 ? choices.values().next().value : undefined))
      if (!operation) continue
      if (
        saved &&
        saved.sessionId === entry.sessionId &&
        saved.intentId === entry.intentId &&
        saved.input.orderId === input.orderId &&
        attemptOperation(saved) === operation
      )
        continue
      gaps.add(JSON.stringify([entry.sessionId, operation, input.orderId]))
    }
    if (gaps.size)
      for (const job of byId.values()) {
        if (!gaps.has(applicationKey(job))) continue
        const owner = intents.get(job.intentId)
        if (owner) owner.orderHistoryGap = true
      }
  }
  for (const job of byId.values()) {
    syncOpen(job)
    const owner = intents.get(job.intentId)
    const cap =
      owner && ['verifying', 'running', 'uncertain'].includes(job.status)
        ? state.capabilities.find((c) => c.id === job.capabilityId)
        : undefined
    if (cap && owner) job.orderOperation ??= boundOperation(state, cap, owner)
    if (job.status === 'verifying') {
      // Older processes could have persisted the provider's unverified
      // response before stopping. Validate it before releasing dependants.
      try {
        if (job.result === undefined || (job.orderOperation && !cap))
          throw new ToolError('外部回执未能确认结果。', true)
        if (cap && cap.kind !== 'builtin')
          job.result = checkOrderResult(cap, job.input, job.result, 200, job.orderOperation ?? null)
        update(job, 'completed')
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        if (job.orderOperation && !job.sandbox) holdOrder(job, error.message)
        else {
          job.feedback = true
          delete job.result
          update(job, 'failed', error.message)
        }
      }
    } else if (['created', 'running'].includes(job.status)) {
      job.feedback = true
      if (job.status === 'running' && job.orderOperation && !job.sandbox)
        holdOrder(job, '服务曾中断，请核实外部执行结果。')
      else if (job.status === 'running' && !job.safe && !job.sandbox)
        update(job, 'uncertain', '服务曾中断，请核实外部执行结果。')
      else
        update(
          job,
          job.approval && !job.approvedAt && parentState(job) === 'ready' ? 'waiting_approval' : 'queued',
        )
    } else if (pending.includes(job.status)) schedule(job)
    // Older journals recorded a failed or cancelled aggregate even for a
    // reviewed change. Recompute only this projection, never replay actions,
    // send notifications or rewrite the original customer transcript.
    if (owner && !job.sandbox && job.orderOperation && (job.status === 'uncertain' || job.reconciliation))
      summarize(owner, group.get(owner.id)!, job.sessionId)
  }
  return {
    create,
    wait,
    task,
    reportReceipt,
    reconcile,
    recordWithdrawal,
    receiptWithdrawal,
    revoke,
    pendingCapabilities(session: Session, intentId: string) {
      const pending = open.get(session.id)
      return group
        .get(intentId)
        ?.filter((job) => pending?.has(job))
        .flatMap((job) => (job.orderOperation ? [job.orderOperation, job.capabilityId] : [job.capabilityId]))
    },
    historyText,
    receiptJobs,
    readInquiry,
    inquiryGrant,
    withdrawalStatus(session: Session, intent: Intent, operation: string) {
      const job = inquiryTask(session, intent, operation)
      if (!job) return
      const agent = state.agents.find((a) => a.id === session.agentId)
      if (!agent?.enabled || !authorizedSource(state, agent, intent, job, operation)) return 'unavailable'
      // A negative ledger decision is terminal. Only ordinary failures
      // may participate in the retry or retain dialogue.
      return job.reconciliation?.outcome === 'not_executed' ? 'not_executed' : job.status
    },
    writeStatus(session: Session, intent: Intent, operation: string) {
      return inquiryTask(session, intent, operation)?.status
    },
    resultFor(session: Session, intent: Intent, preferWrite = false) {
      const jobs = group.get(intent.id)
      // A second approval or a failed post-check must not obscure an
      // already executed order change on a customer continuation.
      const receipt = preferWrite
        ? jobs?.find((j) => (isOrderWrite(j.capabilityId) || j.orderOperation) && j.status === 'completed')
        : undefined
      const job = receipt ?? jobs?.find((j) => j.status !== 'completed') ?? jobs?.at(-1)
      return job && job.sessionId === session.id && (!job.agentId || job.agentId === session.agentId)
        ? deliveryJob(job, ctx)
        : undefined
    },
    receiptText,
    flushReceipts,
    close() {
      closed = true
      for (const timer of timers.values()) clearTimeout(timer)
      for (const worker of workers.values()) worker.abort()
      for (const wake of observers.values()) wake()
    },
  }
}
