import type { Plan } from './intentPlan.ts'
import type { RuntimeContext } from './tasks.ts'
import { retireContext, superseded } from './intentOrder.ts'
import type { IntentChange } from '../conversation.ts'
import type { Intent, Session } from '../shared.ts'

// A turn closes only the requests that were actually awaiting clarification.
// Marking the prior state lets an earlier cut restore even a missing intent
// without a named slot (e.g. a dependency or an ambiguous order number).
function cancelMissing(intent: Intent) {
  if (intent.status !== 'missing') return false
  intent.wasMissing = true
  intent.status = 'cancelled'
  return true
}

export function closeRequest(change: IntentChange, prior: Intent) {
  if (cancelMissing(prior)) (change.closed ??= []).push(prior.id)
}

function applyBoundary(session: Session, boundary: NonNullable<IntentChange['boundary']>) {
  for (const prior of session.intents) {
    cancelMissing(prior)
    prior.contextClosed = true
    if (prior.topic && boundary === 'topic') prior.topicClosed = true
  }
}

// One compact boundary covers the entire prefix. A targeted refusal must
// never close unrelated requests, including when it matches nothing.
export function withdrawContext(
  session: Session,
  change: IntentChange,
  scoped: ReadonlySet<string> | undefined,
  closeTopic: boolean,
) {
  if (!scoped) {
    change.boundary = closeTopic ? 'topic' : 'context'
    applyBoundary(session, change.boundary)
    return false
  }
  let unconfirmed = false
  for (const prior of session.intents) {
    if (!scoped.has(prior.id)) continue
    closeRequest(change, prior)
    if (prior.status !== 'cancelled') unconfirmed = true
  }
  return unconfirmed
}

// A nested branch owns new intent IDs. Never copy an origin ID or an
// executable task into the branch. Only preceding intents are eligible.
export function restoreContext(
  session: Session,
  change: IntentChange,
  prior: ReadonlyMap<string, Intent>,
): IntentChange {
  const copy: IntentChange = { policyVersion: change.policyVersion }
  if (change.boundary) {
    copy.boundary = change.boundary
    applyBoundary(session, change.boundary)
  }
  for (const id of change.closed ?? []) {
    const intent = prior.get(id)
    if (intent) closeRequest(copy, intent)
  }
  for (const id of change.retired ?? []) {
    const intent = prior.get(id)
    if (intent) retireContext(intent, copy)
  }
  return copy
}

// Register each plan synchronously, before its first durable task. Keep
// supersession, its journal entry and recognition events in the same order.
export function registerIntent(
  session: Session,
  messageId: string,
  intentChange: IntentChange,
  plan: Plan,
  emit: RuntimeContext['emit'],
  flowId?: string,
) {
  const id = session.id
  const { intent, steps } = plan
  intent.messageId = messageId
  if (intent.resumesId) {
    const previous = session.intents.findLast((p) => p.id === intent.resumesId && p.status === 'missing')
    if (previous) {
      for (const prior of superseded(session, previous, intent)) {
        closeRequest(intentChange, prior)
        emit(
          'intent.superseded',
          id,
          { revision: prior.revision, replacement: intent.id },
          undefined,
          prior.id,
        )
      }
    }
  }
  session.intents.push(intent)
  emit(
    'intent.recognized',
    id,
    {
      type: intent.type,
      topic: intent.topic,
      rank: intent.rank,
      priority: intent.priority,
      parentIntentId: intent.parentIntentId,
      resumesId: intent.resumesId,
      interruptedId: intent.interruptedId,
      ...(intent.inquiryFor && { inquiryFor: intent.inquiryFor }),
      ...(intent.missingSlot && { missingSlot: intent.missingSlot }),
      ...(intent.disambiguation && { disambiguation: intent.disambiguation }),
      confidence: intent.confidence,
      entities: intent.entities,
      revision: intent.revision,
    },
    undefined,
    intent.id,
  )
  // A flow may be edited between the decision and the replay. Keep only
  // the name of a tested slot, never the configured comparison literal.
  const { testedSlots } = plan
  emit(
    'policy.evaluated',
    id,
    {
      status: intent.status,
      reason: intent.reason,
      risk: intent.risk,
      steps,
      ...(plan.nodeIds && {
        flowId,
        flowName: plan.flowName,
        nodeOffset: steps.indexOf('识别 · ' + intent.type) + 1,
        nodeIds: plan.nodeIds,
        ...(testedSlots?.length && { testedSlots }),
        edgeIds: plan.edgeIds ?? [],
        branches:
          plan.conditions?.map(({ nodeId, branch, evaluatedRisk }) => ({
            nodeId,
            branch,
            ...(evaluatedRisk && { evaluatedRisk }),
          })) ?? [],
      }),
    },
    undefined,
    intent.id,
  )
  for (const step of plan.calls)
    emit('capability.matched', id, { capabilityId: step.id, approval: step.approval }, undefined, intent.id)
}
