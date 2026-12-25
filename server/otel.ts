// Optional: only imported when the deployment explicitly enables outbound OTLP.
import { ROOT_CONTEXT, trace, type HrTime, type Span } from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  type ReadableSpan,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import type { Exporter } from './performance.ts'

const maxQueued = 1024
const batchSize = 128
const maxTurns = 512

function earlier(a: HrTime, b: HrTime) {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
}

// Some late events (notably time to first audio) describe work that began
// before the first observed stage. Keep only one timestamp per active sampled
// turn, and project an immutable ReadableSpan when the SDK closes its root.
class TurnBatch extends BatchSpanProcessor {
  private readonly earliest = new Map<string, HrTime>()
  // Count spans between public SDK callbacks. A batch leaves the queue
  // when export starts, even if transport later fails.
  private queued = 0
  lastDrop = -Infinity
  readonly loss = { stages: 0, roots: 0, failed: 0 }

  dequeue(count: number) {
    this.queued -= count
  }

  // Reject before creating the child span. Metrics are always recorded.
  // Leave room for active roots plus a batch of new turns during export.
  acceptStage(active: number) {
    const reserve = Math.min(maxTurns, active + batchSize)
    if (this.queued < maxQueued - reserve) return true
    this.loss.stages++
    this.lastDrop = performance.now()
    return false
  }

  override onEnd(span: ReadableSpan) {
    const context = span.spanContext()
    const id = context.traceId
    const first = this.earliest.get(id)
    if (span.parentSpanContext) {
      ++this.queued
      if (!first || earlier(span.startTime, first)) this.earliest.set(id, span.startTime)
      return super.onEnd(span)
    }
    this.earliest.delete(id)
    if (this.queued >= maxQueued) {
      this.loss.roots++
      this.lastDrop = performance.now()
      return
    }
    ++this.queued
    if (!first || !earlier(first, span.startTime)) return super.onEnd(span)
    const [sec, ns] = span.endTime
    const borrow = ns < first[1] ? 1 : 0
    super.onEnd({
      name: span.name,
      kind: span.kind,
      spanContext: () => context,
      startTime: first,
      endTime: span.endTime,
      duration: [sec - first[0] - borrow, ns - first[1] + borrow * 1e9],
      status: span.status,
      attributes: span.attributes,
      links: span.links,
      events: span.events,
      ended: span.ended,
      resource: span.resource,
      instrumentationScope: span.instrumentationScope,
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
    })
  }
}

export function createOtel(base: string, intervalMs: number, ratio: number): Exporter {
  const url = URL.parse(base)
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('OTLP requires HTTPS or a loopback HTTP collector')
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw Error('Invalid OTLP trace sampling ratio')
  const endpoint = url.href.replace(/\/+$/, '')
  const timeoutMillis = Math.min(4000, intervalMs - 100)
  const resource = resourceFromAttributes({ 'service.name': 'servicecat' })
  let metricError = false,
    traceError = false
  class Metrics extends OTLPMetricExporter {
    override export(...[batch, done]: Parameters<OTLPMetricExporter['export']>) {
      super.export(batch, (r) => {
        metricError = r.code !== 0
        done(r)
      })
    }
  }
  class Traces extends OTLPTraceExporter {
    override export(...[batch, done]: Parameters<OTLPTraceExporter['export']>) {
      processor.dequeue(batch.length)
      super.export(batch, (r) => {
        traceError = r.code !== 0
        if (traceError) processor.loss.failed += batch.length
        done(r)
      })
    }
  }
  const metrics = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new Metrics({ url: endpoint + '/v1/metrics', timeoutMillis }),
        exportIntervalMillis: intervalMs,
        exportTimeoutMillis: timeoutMillis,
      }),
    ],
  })
  const processor = new TurnBatch({
    exporter: new Traces({ url: endpoint + '/v1/traces', timeoutMillis }),
    scheduledDelayMillis: intervalMs,
    maxQueueSize: maxQueued,
    maxExportBatchSize: batchSize,
    exportTimeoutMillis: timeoutMillis,
  })
  const traces = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [processor],
  })
  const meter = metrics.getMeter('servicecat'),
    tracer = traces.getTracer('servicecat')
  meter.createObservableCounter('servicecat.trace.losses').addCallback((result) => {
    const { stages, roots, failed } = processor.loss
    result.observe(stages, { reason: 'stage_queue_full' })
    result.observe(roots, { reason: 'root_queue_full' })
    result.observe(failed, { reason: 'export_failed' })
  })
  const latency = meter.createHistogram('servicecat.stage.duration', {
    unit: 'ms',
    advice: {
      explicitBucketBoundaries: [1, 5, 10, 20, 40, 80, 160, 320, 640, 1000, 2000, 4000, 8000, 15000, 30000],
    },
  })
  const transfer = meter.createCounter('servicecat.voice.transfer', { unit: 'By' })
  const pressure = meter.createHistogram('servicecat.voice.pending', {
    unit: 'By',
    advice: { explicitBucketBoundaries: [0, 640, 2048, 4096, 8192, 16384, 32768, 65536, 131072] },
  })
  const calls = meter.createHistogram('servicecat.voice.active_calls')
  const events = meter.createCounter('servicecat.events')
  const memory = meter.createGauge('servicecat.process.memory', { unit: 'By' })
  const cpu = meter.createGauge('servicecat.process.cpu', { unit: '%' })
  const drift = meter.createGauge('servicecat.process.timer.drift', { unit: 'ms' })
  // Keys are only used for local correlation. All exported IDs are SDK-generated.
  const roots = new Map<string, { span: Span; last: number }>()
  function end(key: string) {
    const entry = roots.get(key)!
    entry.span.end(entry.last)
    roots.delete(key)
  }
  return {
    ratio,
    status() {
      if (metricError || traceError) return 'error'
      return performance.now() - processor.lastDrop < 2 * intervalMs ? 'overloaded' : 'active'
    },
    traceLoss: () => ({ ...processor.loss }),
    duration(phase, value, time, key) {
      latency.record(value, { phase })
      if (!ratio || !key) return
      let root = roots.get(key)
      if (!root) {
        if (roots.size >= maxTurns) end(roots.keys().next().value!)
        root = {
          span: tracer.startSpan('servicecat.turn', { startTime: time - value }, ROOT_CONTEXT),
          last: time,
        }
        roots.set(key, root)
      }
      root.last = Math.max(time, root.last)
      if (root.span.isRecording() && processor.acceptStage(roots.size))
        tracer
          .startSpan(
            'servicecat.' + phase,
            { startTime: time - value },
            trace.setSpan(ROOT_CONTEXT, root.span),
          )
          .end(time)
    },
    interval(p) {
      for (const [key, root] of roots) if (p.time - root.last >= 15000) end(key)
      transfer.add(p.rxBytes, { direction: 'up' })
      transfer.add(p.txBytes, { direction: 'down' })
      pressure.record(p.pendingBytes, { measurement: 'current' })
      pressure.record(p.peakBytes, { measurement: 'peak' })
      calls.record(p.calls)
      events.add(p.droppedFrames, { type: 'capture_dropped' })
      events.add(p.interruptions, { type: 'playback_interrupted' })
      events.add(p.failures, { type: 'failure' })
      if (p.process) {
        cpu.record(p.process.cpuPct)
        memory.record(p.process.rssBytes, { type: 'rss' })
        memory.record(p.process.heapBytes, { type: 'heap' })
        drift.record(p.process.loopMs)
      }
    },
    async shutdown() {
      for (const key of roots.keys()) end(key)
      await Promise.allSettled([metrics.shutdown(), traces.shutdown()])
    },
  }
}
