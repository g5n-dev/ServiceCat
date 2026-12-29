import type { EventRecord } from './execution.ts'

// This summary belongs to the originating staff turn. It stores the
// observed branch and tested slot, never node expressions, model prompts,
// connector inputs, or an executable copy of the flow.
export type FlowPath = {
  eventId: string
  sessionId: string
  intentId: string
  at: number
  flowId: string
  name?: string
  nodes: { id: string; label: string; branch?: 'yes' | 'no'; field?: string }[]
}

export function flowEvidence(e: EventRecord): FlowPath | undefined {
  if (e.type !== 'policy.evaluated' || !e.sessionId || !e.intentId || !Number.isFinite(e.time)) return
  const { steps, nodeIds, flowId, flowName, branches, testedSlots } = e.data
  // Priority, topic and order-context metadata can precede recognition.
  // Older events lack the explicit offset. Use their recognition marker,
  // never an assumed first row or a later version of the flow.
  if (typeof flowId !== 'string' || !Array.isArray(steps) || !Array.isArray(nodeIds) || !nodeIds.length)
    return
  const offset =
    typeof e.data.nodeOffset === 'number'
      ? e.data.nodeOffset
      : steps.findIndex((step) => typeof step === 'string' && step.startsWith('识别 · ')) + 1
  if (
    !Number.isSafeInteger(offset) ||
    offset < 1 ||
    steps.length < nodeIds.length + offset ||
    typeof steps[offset - 1] !== 'string' ||
    !steps[offset - 1].startsWith('识别 · ')
  )
    return
  const paths = new Map<string, 'yes' | 'no'>()
  if (Array.isArray(branches))
    for (const b of branches) if (b?.branch === 'yes' || b?.branch === 'no') paths.set(b.nodeId, b.branch)
  const fields = new Map<string, string>()
  if (Array.isArray(testedSlots))
    for (const s of testedSlots)
      if (['orderId', 'address', 'order_time', 'shipping_status'].includes(s?.field))
        fields.set(s.nodeId, s.field)
  const nodes: FlowPath['nodes'] = []
  for (const [i, id] of nodeIds.entries()) {
    const label = steps[i + offset]
    if (typeof id !== 'string' || typeof label !== 'string') return
    const branch = paths.get(id)
    const field = fields.get(id)
    nodes.push({ id, label, ...(branch && { branch }), ...(field && { field }) })
  }
  return {
    eventId: e.id,
    at: e.time,
    sessionId: e.sessionId,
    intentId: e.intentId,
    flowId,
    nodes,
    ...(typeof flowName === 'string' && { name: flowName }),
  }
}
