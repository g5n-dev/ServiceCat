import { createHash, randomUUID } from 'node:crypto'
import type { TaskDecision, DecisionAction } from '../execution.ts'
import type { Session, State, Task } from '../shared.ts'

const snapshotBudget = 64 * 1024
const bounded = (value: unknown) => {
  const text = JSON.stringify(value) ?? 'null'
  return text.length <= snapshotBudget ? text : text.slice(0, snapshotBudget) + '…[truncated]'
}

/** Build an immutable staff-only decision row inside the caller's transaction. */
export function taskDecision(
  state: State,
  session: Session,
  job: Task & { fingerprint?: unknown },
  input: {
    action: DecisionAction
    actor?: { id?: string; name: string }
    outcome: string
    note?: string
    traceId: string
    tenantId: string
    priorDecisionId?: string
  },
): TaskDecision {
  const intent = session.intents.find((item) => item.id === job.intentId)
  const original = session.messages.find((message) => message.id === intent?.messageId)
  const order = state.orders?.find((item) => item.id === job.input.orderId)
  const execution = input.action === 'complete' || input.action === 'fail' || input.action === 'uncertain'
  const orderSnapshot = order && bounded({ id: order.id, status: order.status, address: order.address })
  const knowledgeRefs = state.tasks.flatMap((candidate) => {
    const candidateIntent = session.intents.find((item) => item.id === candidate.intentId)
    if (
      candidate.sessionId !== job.sessionId ||
      (candidate.intentId !== job.intentId && candidateIntent?.messageId !== intent?.messageId) ||
      !candidate.result ||
      candidate.capabilityId !== 'knowledge.query'
    )
      return []
    const result = candidate.result as Record<string, unknown>
    const documentEntityId = result.documentEntityId
    if (typeof documentEntityId !== 'string') return []
    return [
      {
        documentEntityId,
        ...(typeof result.documentRevision === 'string' &&
          result.documentRevision && { documentRevision: result.documentRevision }),
      },
    ]
  })
  return {
    id: randomUUID(),
    taskId: job.id,
    intentId: job.intentId,
    sessionId: job.sessionId,
    traceId: input.traceId,
    tenantId: input.tenantId,
    action: input.action,
    actorId: input.actor?.id,
    actorName: input.actor?.name ?? 'system',
    at: Date.now(),
    outcome: input.outcome,
    sandbox: !!job.sandbox,
    ...(typeof job.fingerprint === 'string' && { fingerprint: job.fingerprint }),
    capabilityId: job.capabilityId,
    ruleId: intent?.ruleId,
    flowId: state.agents.find((agent) => agent.id === job.agentId)?.flowId,
    policyRevision: state.policyRevision,
    policyVersion: original?.caseInfo?.policyVersion,
    promptVersion: original?.caseInfo?.promptVersion,
    knowledgeRefs,
    inputHash: createHash('sha256').update(JSON.stringify(job.input)).digest('hex'),
    inputSnapshot: bounded(job.input),
    ...(orderSnapshot && (execution ? { afterSnapshot: orderSnapshot } : { beforeSnapshot: orderSnapshot })),
    ...(execution &&
      job.result !== undefined && {
        resultHash: createHash('sha256').update(JSON.stringify(job.result)).digest('hex'),
        resultSnapshot: bounded(job.result),
      }),
    ...(input.priorDecisionId && { priorDecisionId: input.priorDecisionId }),
    ...(input.note && { note: input.note }),
  }
}
