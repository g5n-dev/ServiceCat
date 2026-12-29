export type DecisionAction =
  | 'approve'
  | 'cancel'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'accept'
  | 'reject'
  | 'reconcile'
  | 'receipt'
  | 'complete'
  | 'fail'
  | 'uncertain'

export type TaskDecision = {
  id: string
  taskId: string
  intentId: string
  sessionId: string
  traceId: string
  tenantId: string
  action: DecisionAction
  actorId?: string
  actorName: string
  at: number
  outcome: string
  sandbox?: boolean
  fingerprint?: string
  capabilityId: string
  ruleId?: string
  flowId?: string
  policyRevision?: number
  policyVersion?: string
  promptVersion?: string
  knowledgeRefs: { documentEntityId: string; documentRevision?: string }[]
  inputHash: string
  inputSnapshot: string
  beforeSnapshot?: string
  afterSnapshot?: string
  resultHash?: string
  resultSnapshot?: string
  priorDecisionId?: string
  note?: string
}

export type Task = {
  // Staff playback only. Stored with the task, with no tool payload, text,
  // operator, approval grant or other authorization material.
  receiptLog?: {
    sessionId: string
    intentId: string
    taskId: string
    items: { id: string; type: string; time: number; seq: number; attempts: number; gap?: string }[]
  }
  knowledgeRank?: import('./knowledge.ts').RecallRank
  // Derived staff view only. Never trust a client verdict at dispatch.
  withdrawalChoice?: {
    messageId: string
    at: number
    human?: true
    previous?: { messageId: string; at: number; answer?: { messageId: string; at: number } }
    unrecognized?: true
    answer?: { messageId: string; at: number }
  }
  withdrawalChoiceVersion?: string
  feeAuthorizationWithdrawn?: true
  feeAuthorizationUnverified?: true
  refundApplicationWithdrawn?: true
  refundWithdrawalSource?: { messageId: string; at: number }
  // A customer asked to withdraw this action. Its outcome is still
  // determined by the task and, for dispatched writes, the actual receipt.
  withdrawalRequest?: { messageId: string; at: number }
  sandbox?: boolean
  id: string
  sessionId: string
  intentId: string
  capabilityId: string
  status: string
  createdAt: number
  updatedAt: number
  attempts: number
  input: Record<string, unknown>
  orderOperation?: 'order.refund' | 'order.cancel' | 'order.address'
  reconciliation?: {
    outcome: 'executed' | 'not_executed'
    reviewer: string
    reviewedAt: number
    note: string
    reason: string
    // Immutable evidence as seen by the reviewer. Later conversation
    // must not turn a closed dispute into a new pending withdrawal.
    humanWithdrawal?: {
      messageId: string
      at: number
      latestMessageId?: string
      previous?: NonNullable<Task['withdrawalChoice']>['previous']
    }
  }
  receipt?: {
    receiptId: string
    executedAt: number
    reportedAt: number
    withdrawalAt?: number
    source: 'entry' | 'admin'
    review?: 'accepted' | 'rejected'
    reviewer?: string
    reviewedAt?: number
    note?: string
  }
  result?: unknown
  error?: string
  [key: string]: unknown
}
export type EventRecord = {
  id: string
  type: string
  sessionId: string
  agentId?: string
  intentId?: string
  taskId?: string
  tenantId: string
  version: number
  traceId: string
  time: number
  data: Record<string, unknown>
}
export type Order = { id: string; status: string; address: string }

// The action and the rest of its DSL flow can finish differently. Prefer
// journal links to timestamps or array order (the store is newest first).
// Never infer another intent's result from the session or order alone.
export function orderFlowOutcome(tasks: readonly Task[], intentId: string, sessionId: string) {
  if (!intentId || !sessionId) return
  let task: Task | undefined
  for (const t of tasks) {
    if (t.sessionId !== sessionId || t.intentId !== intentId || t.sandbox || !t.orderOperation) continue
    if (task) return // Ambiguous ownership in an older journal.
    task = t
  }
  if (!task?.id || !task.input?.orderId) return
  const outcome = task.reconciliation?.outcome ?? (task.status === 'uncertain' ? 'uncertain' : undefined)
  if (
    !outcome ||
    (outcome === 'executed' && task.status !== 'completed') ||
    (outcome === 'not_executed' && task.status !== 'failed')
  )
    return

  const children = new Map<string, Task[]>()
  for (const t of tasks) {
    if (
      t.sessionId !== sessionId ||
      t.intentId !== intentId ||
      t.sandbox ||
      !t.id ||
      t.status !== 'cancelled' ||
      typeof t.dependsOn !== 'string' ||
      (t.input?.orderId && t.input.orderId !== task.input.orderId)
    )
      continue
    const list = children.get(t.dependsOn) ?? []
    list.push(t)
    children.set(t.dependsOn, list)
  }
  const cancelled: Task[] = []
  const seen = new Set([task.id])
  for (const id of seen) {
    for (const t of children.get(id) ?? []) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      cancelled.push(t)
    }
  }
  return { task, outcome, cancelled } as const
}
