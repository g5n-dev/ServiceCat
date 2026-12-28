import type { Task } from '../shared.ts'

// Durable task fields used by the scheduler. Pure decisions in this module
// never persist records, wake a worker, read a tool result, or emit an event.
export type Job = Task & {
  sandbox?: boolean
  dependsOn?: string
  waitMs?: number
  due?: number
  fingerprint?: string
  inquiryScope?: string
  reviewedWithdrawal?: string
  handoff?: string
  approvedAt?: number
  approval?: boolean
  feedback?: boolean
  template?: string
  agentId?: string
  safe?: boolean
}

export type JobStatus =
  | 'waiting_approval'
  | 'queued'
  | 'paused'
  | 'running'
  | 'verifying'
  | 'failed'
  | 'uncertain'
  | 'completed'
  | 'cancelled'
export const pending: readonly string[] = ['waiting_approval', 'queued', 'paused']
export const active: readonly string[] = ['queued', 'running', 'verifying']
export const terminal: readonly string[] = ['completed', 'failed', 'cancelled', 'uncertain']

// Precedence is independent of completion order. A client receipt requires
// adjudication even when another step was cancelled. Avoid a status array and
// repeated scans for every transition of a long workflow.
export function intentState(jobs: readonly Task[]) {
  let complete = true,
    approval = false,
    receipt = false
  let cancellation: Task | undefined
  let failure: Task | undefined
  for (const job of jobs) {
    if (job.status !== 'completed') complete = false
    if (job.status === 'failed' || job.status === 'uncertain') failure ??= job
    if (job.status === 'cancelled') cancellation ??= job
    if (job.status === 'waiting_approval') approval = true
    if (job.receipt && !job.receipt.review) receipt = true
  }
  const status = failure
    ? 'failed'
    : complete
      ? 'completed'
      : receipt
        ? 'waiting_approval'
        : cancellation
          ? 'cancelled'
          : approval
            ? 'waiting_approval'
            : 'executing'
  return { status, reason: failure?.error || cancellation?.error }
}

export function failedAttempt(
  job: Pick<Job, 'safe' | 'attempts'>,
  failure: {
    completing: boolean
    dispatched: boolean
    cancelled: boolean
    aborted: boolean
    retries: number
    error: { message: string; uncertain?: boolean; transient?: boolean }
  },
): { status: JobStatus; error?: string; retryMs?: number } {
  const { completing, dispatched, cancelled, aborted, retries, error } = failure
  if (completing)
    return dispatched
      ? { status: 'uncertain', error: '外部操作结果未能保存，请人工核实，暂勿重复提交。' }
      : { status: 'failed', error: '执行结果写入失败，本地操作已回滚，请重试。' }
  const uncertain = dispatched && !job.safe && (aborted || error.uncertain)
  if (cancelled && !uncertain) return { status: 'cancelled' }
  if (job.safe && (aborted || error.transient) && job.attempts <= retries)
    return { status: 'queued', retryMs: 200 * 2 ** (job.attempts - 1) }
  return { status: uncertain ? 'uncertain' : 'failed', error: aborted ? '执行超时' : error.message }
}

export function recoverAttempt(job: Job, parentReady: boolean): { status: JobStatus; error?: string } {
  if (job.status === 'running' && !job.safe && !job.sandbox)
    return { status: 'uncertain', error: '服务曾中断，请核实外部执行结果。' }
  return { status: job.approval && !job.approvedAt && parentReady ? 'waiting_approval' : 'queued' }
}
