import { flowEvidence, type FlowPath } from '../flowEvidence.ts'
import type { EventRecord, Task, Intent, Session } from '../shared.ts'
import { eventLabels } from './eventLabels.ts'

// Every entry on the wheel refers to a recorded plan or a task receipt.
// A visited approval node in the plan is not proof that approval was given.
export type PathPoint = {
  key: string
  kind: 'node' | 'match' | 'receipt' | 'prediction'
  label: string
  title?: string
  nodeId?: string
  flowId?: string
  flowName?: string
  capabilityId?: string
  branch?: 'yes' | 'no'
  field?: string
  requiresApproval?: boolean
}
export const receipts = new Set([
  'execution.dispatched',
  'execution.completed',
  'execution.failed',
  'execution.waiting_approval',
  'execution.approved',
  'execution.approval_invalidated',
  'execution.uncertain',
  'execution.reconciled',
  'execution.cancelled',
  'execution.paused',
  'execution.retrying',
  'execution.receipt_reported',
  'execution.receipt_accepted',
  'execution.receipt_rejected',
  'execution.cancellation_unavailable',
])
export const statusLabels: Record<string, string> = {
  completed: '任务完成',
  waiting_approval: '等待审批',
  failed: '执行失败',
  cancelled: '已取消',
  uncertain: '待核实结果',
  paused: '已暂停',
  queued: '进入队列',
  running: '执行中',
  executing: '执行中',
}
export function recordedPath(e: EventRecord): PathPoint[] {
  const data = e.data
  if (e.type === 'capability.matched' && typeof data.capabilityId === 'string')
    return [
      {
        key: e.id,
        kind: 'match',
        label: '匹配能力',
        capabilityId: data.capabilityId,
        requiresApproval: data.approval === true,
      },
    ]
  const path = flowEvidence(e)
  return path ? expandPath(path) : []
}

export function expandPath(path: FlowPath): PathPoint[] {
  return path.nodes.map(({ id, label, branch, field }, index) => ({
    key: path.eventId + '/' + index,
    kind: 'node',
    nodeId: id,
    flowId: path.flowId,
    flowName: path.name,
    title: label,
    label: '流程规划',
    branch,
    field,
  }))
}
export function savedPath(session: Session, intent: Intent) {
  if (!intent.messageId) return
  return session.messages
    .findLast((m) => m.id === intent.messageId)
    ?.caseInfo?.paths?.find((p) => p.sessionId === session.id && p.intentId === intent.id)
}

export function receiptPoint(e: EventRecord, job: Task): PathPoint | undefined {
  if (
    !receipts.has(e.type) ||
    e.sessionId !== job.sessionId ||
    e.taskId !== job.id ||
    (e.intentId && e.intentId !== job.intentId)
  )
    return
  return { key: e.id, kind: 'receipt', label: eventLabels[e.type], capabilityId: job.capabilityId }
}
// Use the same fallback for live and historical views. A retained receipt
// can be newer and more specific than the current task status.
export function snapshotPoint(job: Task, last?: string): PathPoint | undefined {
  if (!Object.hasOwn(statusLabels, job.status)) return
  if (
    last &&
    (last === 'execution.' + job.status ||
      last === 'execution.reconciled' ||
      last.startsWith('execution.receipt_') ||
      last === 'execution.approval_invalidated' ||
      last === 'execution.cancellation_unavailable' ||
      !['failed', 'completed', 'cancelled', 'uncertain', 'waiting_approval'].includes(job.status))
  )
    return
  return {
    key: job.id + '/snapshot',
    kind: 'receipt',
    label: statusLabels[job.status],
    capabilityId: job.capabilityId,
  }
}

// Point lookup is bounded by the retained session event window. Omit
// unrelated tasks even when another intent calls the same capability.
export function livePath(
  events: EventRecord[],
  jobs: Task[],
  sessionId: string,
  intentId: string,
  archived?: FlowPath,
) {
  const owned = new Map(
    jobs.filter((j) => j.sessionId === sessionId && j.intentId === intentId).map((j) => [j.id, j]),
  )
  const track: PathPoint[] = []
  const seen = new Map<string, string>()
  for (const e of events) {
    if (e.sessionId !== sessionId) continue
    const job = e.taskId && owned.get(e.taskId)
    if (job) {
      const point = receiptPoint(e, job)
      if (point) {
        seen.set(job.id, e.type)
        track.push(point)
      }
    } else if (e.intentId === intentId) track.push(...recordedPath(e))
  }
  if (
    archived &&
    archived.sessionId === sessionId &&
    archived.intentId === intentId &&
    !track.some((p) => p.kind === 'node')
  )
    track.unshift(...expandPath(archived))
  for (const job of owned.values()) {
    const item = snapshotPoint(job, seen.get(job.id))
    if (item) track.push(item)
  }
  return track
}
