import type { EventRecord } from './shared.ts'
import { modelStats, ms } from './sessionApm.ts'
import { tokenCounts, tokenScene, type TokenScene, type TokenCounts } from './usage.ts'

export type CallState = 'success' | 'failed' | 'interrupted' | 'incomplete'
export type ModelCall = {
  event: EventRecord
  model: string
  modelId: string
  variant: string
  scene: TokenScene
  status: CallState
  duration?: number
  first?: number
  usage?: TokenCounts
}
type Start = { event: EventRecord; first?: number }

// Events are in commit order. A start or first token may be outside the
// retained window. Never use elapsed event timestamps in place of model timing.
export function recentCalls(events: EventRecord[]) {
  const calls: ModelCall[] = []
  const active = new Map<string, Map<string, Start>>()
  const turnTraces = new Map<string, string>()
  let receipts = 0
  function add(status: CallState, start?: Start, end?: EventRecord) {
    const event = end ?? start!.event
    const model = String(event.data.model || start?.event.data.model || '')
    const modelId = String(event.data.modelId || start?.event.data.modelId || '')
    calls.push({
      event,
      model,
      modelId,
      variant: JSON.stringify([modelId, model]),
      status,
      scene: tokenScene(event),
      first: start?.first,
      duration: ms(end?.data.durationMs),
      usage: status === 'success' ? tokenCounts(event) : undefined,
    })
  }
  for (const event of events) {
    const { type, data, tenantId, sessionId, traceId, intentId } = event
    if (data.sandbox === true) continue
    if (data.personalPlan === true) {
      if (type === 'model.completed') receipts++
      continue
    }
    if (type === 'message.received' || type === 'message.user') {
      if (data.messageId) turnTraces.set(JSON.stringify([tenantId, sessionId, data.messageId]), traceId)
      continue
    }
    if ((type === 'runtime.interrupted' || type === 'runtime.recovered') && data.generation === true) {
      const trace = data.turnId ? turnTraces.get(JSON.stringify([tenantId, sessionId, data.turnId])) : traceId
      if (!sessionId || !trace) continue
      const key = JSON.stringify([tenantId, sessionId, trace])
      active.get(key)?.forEach((start) => add('interrupted', start))
      active.delete(key)
      continue
    }
    if (!['model.started', 'model.first_token', 'model.completed', 'model.failed'].includes(type)) continue
    const key = JSON.stringify([tenantId, sessionId, traceId])
    const jobs = active.get(key) ?? new Map<string, Start>()
    const id = intentId || ''
    const current = jobs.get(id)
    if (type === 'model.started' || type === 'model.first_token') {
      if (type === 'model.started' && current) add('incomplete', current)
      const start: Start = type === 'model.first_token' && current ? current : { event }
      if (type === 'model.first_token') start.first ??= ms(data.durationMs)
      jobs.set(id, start)
      active.set(key, jobs)
    } else {
      add(type === 'model.completed' ? 'success' : 'failed', current, event)
      jobs.delete(id)
      if (!jobs.size) active.delete(key)
    }
  }
  for (const jobs of active.values()) for (const start of jobs.values()) add('incomplete', start)
  calls.reverse().sort((a, b) => b.event.time - a.event.time)
  return { calls, receipts }
}

function timings(calls: ModelCall[], field: 'duration' | 'first') {
  const values = calls.flatMap((c) => (c[field] === undefined ? [] : [c[field]])).sort((a, b) => a - b)
  const p = (q: number) => values[Math.ceil(values.length * q) - 1] as number | undefined
  return { n: values.length, p50: p(0.5), p95: p(0.95), p99: p(0.99) }
}

export function callSummary(calls: ModelCall[]) {
  const tokens = modelStats(calls.filter((c) => c.status === 'success').map((c) => c.event))
  const counts = { success: 0, failed: 0, interrupted: 0, incomplete: 0 }
  for (const c of calls) counts[c.status]++
  const resolved = counts.success + counts.failed
  return {
    counts,
    successRate: resolved ? counts.success / resolved : null,
    duration: timings(calls, 'duration'),
    first: timings(calls, 'first'),
    tokens,
  }
}
