import type { TurnCall, TurnCallHistory } from '../routing.ts'
import type { Task } from '../shared.ts'

const maxCalls = 32
export function record(trace: TurnCallHistory, call: TurnCall) {
  if (trace.calls.length === maxCalls) {
    trace.calls.shift()
    trace.dropped++
  }
  trace.calls.push(call)
  return call
}

// Copy the compact descriptors, never the previous results. A failed SQLite
// transaction can restore the prior provisional intent with its original trace.
export function closeHistory(
  trace?: TurnCallHistory,
  reason: 'discarded' | 'stale' = 'discarded',
): TurnCallHistory {
  return {
    dropped: trace?.dropped ?? 0,
    calls:
      trace?.calls.map((call) => (call.outcome === 'prepared' ? { ...call, outcome: reason } : call)) ?? [],
  }
}

export function elapsed(start: number) {
  return Math.round((performance.now() - start) * 100) / 100
}

export function firstDispatch(task: Task, revision: number, started: number): TurnCall {
  return {
    phase: 'direct',
    capabilityId: task.capabilityId,
    revision,
    durationMs: Math.max(0, Number(task.firstDispatchedAt ?? task.createdAt) - started),
    outcome: 'dispatched',
    taskId: task.id,
  }
}
