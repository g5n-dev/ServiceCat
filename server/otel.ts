// Optional: only imported when the deployment explicitly enables outbound OTLP.
import { ROOT_CONTEXT, trace, type Span } from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import type { Exporter } from './performance.ts'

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
      super.export(batch, (r) => {
        traceError = r.code !== 0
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
  const traces = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new Traces({ url: endpoint + '/v1/traces', timeoutMillis }),
        scheduledDelayMillis: intervalMs,
        maxQueueSize: 1024,
        maxExportBatchSize: 128,
        exportTimeoutMillis: timeoutMillis,
      }),
    ],
  })
  const meter = metrics.getMeter('servicecat'),
    tracer = traces.getTracer('servicecat')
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
    status: () => (metricError || traceError ? 'error' : 'active'),
    duration(phase, value, time, key) {
      latency.record(value, { phase })
      if (!ratio || !key) return
      let root = roots.get(key)
      if (!root) {
        if (roots.size >= 512) end(roots.keys().next().value!)
        root = {
          span: tracer.startSpan('servicecat.turn', { startTime: time - value }, ROOT_CONTEXT),
          last: time,
        }
        roots.set(key, root)
      }
      root.last = Math.max(time, root.last)
      if (root.span.isRecording())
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
