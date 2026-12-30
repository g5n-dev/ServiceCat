import type { EventRecord } from './execution.ts'

// A completed candidate has a billable receipt even when another candidate
// supplies the answer. Only that answer can close the logical generation.
export const discardedModel = (e: EventRecord) =>
  e.type === 'model.completed' && e.data.routeDisposition === 'discarded'
export const reflexReceipt = (e: EventRecord) =>
  e.type === 'model.completed' && e.data.stage === 'voice_reflex'
export const plannerReceipt = (e: EventRecord) =>
  e.type === 'model.completed' &&
  (e.data.stage === 'planner_decomposition' || e.data.stage === 'planner_evaluation')
export const auxiliaryReceipt = (e: EventRecord) => reflexReceipt(e) || plannerReceipt(e)
export const modelResult = (e: EventRecord) =>
  e.type === 'model.failed' || (e.type === 'model.completed' && !discardedModel(e) && !auxiliaryReceipt(e))
export const modelAudit = (e: EventRecord) => e.type === 'model.arbitrated' || discardedModel(e)

export function modelIdentity(start?: EventRecord, end?: EventRecord, decision?: EventRecord) {
  const result = end?.data
  // The winning stream can be interrupted before there is a terminal event.
  const candidates = decision?.data.candidates
  const winner = Array.isArray(candidates) && candidates.find((c) => c?.status === 'selected')
  const known =
    winner && typeof winner.id === 'string'
      ? { modelId: winner.id, model: winner.name, provider: winner.provider }
      : start?.data
  // The start names the preferred model. Never borrow its name or provider
  // for a different winner when a partial terminal record survives.
  const source = result?.modelId && result.modelId !== known?.modelId ? undefined : known
  return {
    modelId: String(result?.modelId || source?.modelId || ''),
    model: String(result?.model || source?.model || ''),
    provider: String(result?.provider || source?.provider || ''),
  }
}
