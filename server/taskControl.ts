import { z } from 'zod'
import type { Capability } from '../shared.ts'
import { isReadTransport } from '../capabilityRules.ts'
import { type Job, type JobStatus, pending } from './taskState.ts'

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
  constructor(message = '回执或任务状态已变化，请刷新后核实。') {
    super(message)
  }
}

export type TaskAction = 'approve' | 'cancel' | 'pause' | 'resume' | 'retry' | 'accept' | 'reject'
type Control = {
  operator?: string
  decision?: z.infer<typeof receiptDecision>
  now: number
  parentReady: boolean
  feedback: boolean
  runningCapability?: Capability
}
type Transition = {
  patch?: Partial<Pick<Job, 'receipt' | 'feedback' | 'approvedAt'>>
  status?: JobStatus
  event?: string
  data?: Record<string, unknown>
  error?: string
  abort?: true
}

// Decide against the observed version. The caller stages the patch, audit
// and dependent cancellations in one transaction before acting on abort.
export function controlTask(job: Job, action: TaskAction, control: Control): Transition {
  const { operator, decision, now, parentReady, feedback, runningCapability } = control
  const receipt = job.receipt
  if (action === 'accept' || action === 'reject') {
    if (
      !receipt ||
      receipt.review ||
      !operator ||
      !decision ||
      decision.receiptId !== receipt.receiptId ||
      decision.withdrawalAt !== receipt.withdrawalAt ||
      job.status !== 'waiting_approval' ||
      job.attempts ||
      job.approvedAt
    )
      throw new ReceiptConflict()
    const review = action === 'accept' ? 'accepted' : 'rejected'
    return {
      patch: {
        receipt: { ...receipt, review, reviewer: operator, reviewedAt: now, note: decision.note },
        feedback: action === 'accept',
      },
      event: 'receipt_' + review,
      data: { receiptId: receipt.receiptId, operator },
      status: action === 'accept' ? 'completed' : 'failed',
      error: action === 'reject' ? '端侧执行结果未获认可，已停止后续任务，请人工核实处理。' : undefined,
    }
  }
  if (receipt) throw new ReceiptConflict()
  if (action === 'approve') {
    if (!parentReady) throw new Error('请等待父意图的任务全部成功后再审批。')
    if (job.status === 'waiting_approval')
      return { patch: { approvedAt: now, feedback: true }, event: 'approved', status: 'queued' }
  }
  if (action === 'cancel') {
    if (pending.includes(job.status)) return { patch: { feedback }, status: 'cancelled' }
    if (job.status === 'running') {
      if (!runningCapability || (runningCapability.kind !== 'builtin' && !isReadTransport(runningCapability)))
        throw new Error('请求已提交，无法保证外部操作撤销。')
      return { patch: { feedback }, abort: true }
    }
  }
  if (action === 'pause' && job.status === 'queued') return { status: 'paused' }
  if (action === 'resume' && job.status === 'paused') return { patch: { feedback: true }, status: 'queued' }
  if (
    action === 'retry' &&
    job.status === 'failed' &&
    job.safe &&
    !job.reconciliation &&
    !job.withdrawalRequest
  )
    return {
      patch: { feedback: true, ...(job.approval && { approvedAt: undefined }) },
      event: 'retrying',
      status: job.approval ? 'waiting_approval' : 'queued',
    }
  throw new Error('当前任务状态或幂等配置不允许该操作。')
}
