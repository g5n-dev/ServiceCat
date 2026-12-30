import type { EventRecord } from '../shared.ts'
import { discardedModel, auxiliaryReceipt } from '../modelEvents.ts'
import type { PerformanceSample, PerformanceReport, Phase, PhasePoint } from '../performanceSamples.ts'

export type Traffic = Pick<
  PerformanceSample,
  'calls' | 'flowCalls' | 'rxBytes' | 'txBytes' | 'pendingBytes' | 'peakBytes' | 'droppedFrames'
>
export type Exporter = {
  ratio: number
  status(): PerformanceReport['exporter']
  traceLoss?(): PerformanceReport['traceLoss']
  duration(phase: Phase, value: number, time: number, trace?: string): void
  interval(point: PerformanceSample): void
  shutdown(): Promise<void>
}

// Uniform reservoir per stage. Memory depends on the number of stages, never on
// request rate or the number of tools, users or media packets.
const limit = 512
class Observations {
  count = 0
  max = 0
  values: number[] = []
  add(value: number) {
    ++this.count
    this.max = Math.max(this.max, value)
    const i = this.count <= limit ? this.count - 1 : Math.floor(Math.random() * this.count)
    if (i < limit) this.values[i] = value
  }
  point(): PhasePoint {
    const ordered = this.values.sort((a, b) => a - b)
    const rank = (p: number) => Math.round(ordered[Math.ceil(ordered.length * p) - 1] * 100) / 100
    return {
      count: this.count,
      max: this.max,
      p50: rank(0.5),
      p95: rank(0.95),
      approximate: this.count > limit,
    }
  }
}

export function sampleInterval() {
  const n = Number(process.env.SERVICECAT_SAMPLE_INTERVAL_MS)
  return Number.isSafeInteger(n) && n >= 1000 && n <= 60000 ? n : 5000
}
export function createSampler(
  platform: boolean,
  traffic: () => Traffic,
  exporter?: Exporter,
  intervalMs = sampleInterval(),
) {
  const samples: PerformanceSample[] = []
  const stages = new Map<Phase, Observations>()
  let failures = 0,
    interruptions = 0
  let started = performance.now(),
    cpu = platform ? process.cpuUsage() : undefined
  let closed = false
  // An exporter cannot be allowed to break the HTTP finish callback, the
  // sampling timer, or a committed-event listener. Transport errors reported
  // by the SDK itself are transient and do not trip this synchronous guard.
  let fault = false
  function status(includeProcess: boolean): Pick<PerformanceReport, 'exporter' | 'traceLoss'> {
    if (fault) return { exporter: 'error' }
    try {
      const state = exporter?.status() ?? 'off'
      // The shared queue reflects traffic from every workspace.
      if (platform && includeProcess) return { exporter: state, traceLoss: exporter?.traceLoss?.() }
      return { exporter: state === 'overloaded' ? 'active' : state }
    } catch {
      return { exporter: 'error' }
    }
  }
  function duration(phase: Phase, value: unknown, e?: EventRecord, end = e?.time) {
    if (closed || typeof value !== 'number' || !Number.isFinite(value) || value < 0) return
    let values = stages.get(phase)
    if (!values) stages.set(phase, (values = new Observations()))
    values.add(value)
    if (exporter && !fault) {
      try {
        // One OTLP sink can be shared by all workspaces. Scope the local
        // correlation key without turning any of its parts into OTLP attributes.
        const key =
          exporter.ratio && e?.traceId ? JSON.stringify([e.tenantId, e.sessionId, e.traceId]) : undefined
        exporter.duration(phase, value, end ?? Date.now(), key)
      } catch {
        fault = true
      }
    }
  }
  function committed(events: readonly EventRecord[], ms: number) {
    duration('storage', ms)
    for (const e of events) {
      const d = e.data
      if (d.sandbox === true || discardedModel(e) || auxiliaryReceipt(e)) continue
      if (e.type.endsWith('.failed') || e.type === 'execution.uncertain') ++failures
      switch (e.type) {
        case 'asr.completed': {
          // The completion event carries both durations. Waiting finished
          // when recognition started, not when its response arrived.
          const recognition = d.latencyMs
          const start =
            typeof recognition === 'number' && Number.isFinite(recognition) && recognition >= 0
              ? e.time - recognition
              : e.time
          duration('asrQueue', d.queueMs, e, start)
          duration('asr', recognition, e)
          break
        }
        case 'planning.ready':
          duration('planning', d.planMs, e)
          break
        case 'execution.completed':
        case 'execution.failed':
        case 'execution.uncertain':
          duration('tool', d.durationMs, e)
          break
        case 'model.first_token':
          duration('modelFirst', d.durationMs, e)
          break
        case 'model.completed':
        case 'model.failed':
          duration('model', d.durationMs, e)
          break
        case 'response.generated':
          duration('reply', d.durationMs, e)
          break
        case 'tts.completed':
          duration('tts', d.latencyMs, e)
          break
        case 'sim.downlink':
          duration('tvoice', d.latencyMs, e)
          break
        case 'sim.interrupted':
          ++interruptions
          duration('localStop', d.stopMs, e)
          duration('windowWait', d.waitMs, e)
          break
        case 'sim.local_stop':
          duration('localStop', d.stopMs, e)
          break
        case 'sim.delivery':
          duration('windowWait', d.waitMs, e)
          break
      }
    }
  }
  function sample() {
    if (closed) return
    const now = performance.now()
    const elapsedMs = Math.max(1, Math.round(now - started))
    started = now
    const values: PerformanceSample['values'] = {}
    for (const [key, distribution] of stages) values[key] = distribution.point()
    stages.clear()
    const point: PerformanceSample = {
      time: Date.now(),
      elapsedMs,
      values,
      interruptions,
      failures,
      ...traffic(),
    }
    failures = interruptions = 0
    if (cpu) {
      const { rss, heapUsed } = process.memoryUsage()
      const next = process.cpuUsage()
      const cpuPct = Math.round((next.user + next.system - cpu.user - cpu.system) / elapsedMs) / 10
      cpu = next
      point.process = {
        rssBytes: rss,
        heapBytes: heapUsed,
        cpuPct,
        loopMs: Math.max(0, elapsedMs - intervalMs),
      }
    }
    samples.push(point)
    if (samples.length > 120) samples.shift()
    if (exporter && !fault) {
      try {
        exporter.interval(point)
      } catch {
        fault = true
      }
    }
  }
  const timer = setInterval(sample, intervalMs).unref()
  return {
    committed,
    sample,
    http: (ms: number) => duration('http', ms),
    read(includeProcess = false): PerformanceReport {
      return {
        intervalMs,
        traceRatio: exporter?.ratio ?? 0,
        ...status(includeProcess),
        samples: includeProcess ? samples.slice() : samples.map(({ process: _, ...sample }) => sample),
      }
    },
    close() {
      if (closed) return
      clearInterval(timer)
      sample()
      closed = true
    },
  }
}
