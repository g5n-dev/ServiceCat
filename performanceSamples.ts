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
  exporter: 'off' | 'active' | 'error'
  samples: PerformanceSample[]
}
