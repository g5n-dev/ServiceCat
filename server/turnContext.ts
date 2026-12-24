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
  return copy
}
