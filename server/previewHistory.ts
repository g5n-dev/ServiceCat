import type { PreviewHistory, PreviewStep } from '../conversation.ts'
import type { EventRecord } from '../shared.ts'

const fields = ['orderId', 'address', 'order_time', 'shipping_status'] as const

// A new tracker is scoped to a single draft or speech segment. Values never
// leave that scope. Only per-field revision numbers enter the archive.
export function slotTracker() {
  const values = new Map<string, string>()
  const versions: Record<string, number> = {}
  return (entries?: Record<string, unknown>) => {
    let result: Record<string, number> | undefined
    for (const slot of fields) {
      const value = entries?.[slot]
      if (typeof value !== 'string' || !value) continue
      if (values.get(slot) !== value) {
        values.set(slot, value)
        versions[slot] = (versions[slot] ?? 0) + 1
      }
      ;(result ??= {})[slot] = versions[slot]
    }
    return result
  }
}

// This is a display journal, never part of planning or authorisation. Only the
// server-generated draft or voice receipt may own a preview. A shared trace,
// similar sentence or adjacent timestamp is not sufficient evidence.
export function previewHistory(
  events: EventRecord[],
  sessionId: string,
  turnId: string,
  draftId?: string,
): PreviewHistory | undefined {
  const selected: EventRecord[] = []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.sessionId !== sessionId) continue
    if (
      (draftId && e.type === 'intent.hypothesis.updated' && e.intentId === draftId) ||
      (e.type === 'voice.intent' && e.data.turnId === turnId)
    ) {
      selected.push(e)
      if (e.data.revision === 1 && !draftId) break
      if (e.data.revision === 1 && e.intentId === draftId) break
    }
  }
  if (!selected.length) return
  const steps: PreviewStep[] = []
  const missingPrefix = selected.at(-1)?.data.revision !== 1
  let truncated = missingPrefix
  const versions = slotTracker()
  let last = ''
  for (const { id, data, time, type } of selected.reverse()) {
    if (typeof data.type !== 'string' || typeof data.revision !== 'number') continue
    // Do not let an unrecognized prefix consume the reserved first slot.
    // An explicit withdrawal is meaningful only after a visible estimate.
    const prior = steps.at(-1)
    if (
      (!data.type || data.type === 'unknown') &&
      data.limited !== true &&
      (!prior?.type || prior.type === 'unknown')
    )
      continue
    const step: PreviewStep = { id, at: time, revision: data.revision, type: data.type }
    if (!prior && missingPrefix) step.gapBefore = true
    if (type === 'voice.intent') {
      if (data.limited === true) {
        step.limited = true
        truncated = true
      }
      if (data.source === 'rules' || data.source === 'model' || data.source === 'both')
        step.source = data.source
      if (Array.isArray(data.labels)) step.labels = data.labels
      if (Array.isArray(data.missing)) step.missing = data.missing
      const numbers = data.slots as Record<string, unknown> | undefined
      for (const key of fields) {
        const n = numbers?.[key]
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) (step.slots ??= {})[key] = n
      }
    } else {
      if (data.missingSlot === 'address' || data.missingSlot === 'orderId') step.missing = [data.missingSlot]
      const slots = versions(data.entities as Record<string, unknown> | undefined)
      if (slots) step.slots = slots
      if (typeof data.inquiryFor === 'string') step.inquiry = data.inquiryFor
    }
    const key = JSON.stringify([
      step.type,
      step.missing,
      step.slots,
      step.source,
      step.labels,
      step.inquiry,
      step.limited,
    ])
    if (key === last) continue
    last = key
    // Preserve the first observed prediction as well as the recent changes.
    if (steps.length === 24) {
      const [removed] = steps.splice(1, 1)
      steps[1].gapBefore = removed.id
      truncated = true
    }
    steps.push(step)
  }
  if (steps.length) return { steps, ...(truncated && { truncated }) }
}
