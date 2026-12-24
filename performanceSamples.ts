import type { State } from './shared.ts'
import { buildTurns } from './turns.ts'

export const phases = [
  'asrQueue',
  'asr',
  'planning',
  'tool',
  'modelFirst',
  'model',
  'reply',
  'tts',
  'tvoice',
  'windowWait',
  'localStop',
  'http',
  'storage',
] as const
export type Phase = (typeof phases)[number]
export type PhasePoint = { count: number; p50: number; p95: number; max: number; approximate: boolean }
export type PerformanceSample = {
  time: number
  elapsedMs: number
  values: Partial<Record<Phase, PhasePoint>>
  calls: number
  flowCalls: number
  rxBytes: number
  txBytes: number
  pendingBytes: number
  peakBytes: number
  droppedFrames: number
  interruptions: number
  failures: number
  // Process metrics visible only to platform administrators.
  process?: { cpuPct: number; rssBytes: number; heapBytes: number; loopMs: number }
}
export type PerformanceReport = {
  intervalMs: number
  traceRatio: number
  exporter: 'off' | 'active' | 'error' | 'overloaded'
  // Cumulative service counters, never scoped to a single workspace.
  traceLoss?: { stages: number; roots: number; failed: number }
  samples: PerformanceSample[]
}

// A sample is a time range, not a direct reference to its P95 event.
// Filter sessions first. Keep their complete history for the turn index:
// late playback and approvals can point back outside this interval.
export function turnsInSample(
  state: Pick<State, 'sessions' | 'tasks' | 'events'>,
  sample: Pick<PerformanceSample, 'time' | 'elapsedMs'>,
) {
  const within = (n: number) => n > sample.time - sample.elapsedMs && n <= sample.time
  const active = new Set<string>()
  for (const e of state.events) if (e.sessionId && within(e.time)) active.add(e.sessionId)
  const sessions = state.sessions.filter(
    (s) =>
      !s.simulation?.sandbox &&
      (active.has(s.id) || s.messages.some((m) => m.role === 'user' && !m.inherited && within(m.createdAt))),
  )
  if (!sessions.length) return []
  const ids = new Set(sessions.map((s) => s.id))
  return buildTurns({
    sessions,
    events: state.events.filter((e) => ids.has(e.sessionId)),
    tasks: state.tasks.filter((t) => ids.has(t.sessionId)),
  })
    .filter((t) => !t.input.inherited && (within(t.input.createdAt) || t.events.some((e) => within(e.time))))
    .map(({ session, input, ordinal }) => ({ name: session.name, id: input.id, text: input.text, ordinal }))
}
