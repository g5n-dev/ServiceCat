// node --import tsx scripts/bench-replay-load.ts [waves=5] [successfulBatches=2] [abortMs=2] [plain|varied|mixed]
// Each HTTP client has its own event loop. The chat is deliberately sent
// when the first successful batch plans its last row, before serialization.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { SandboxEvaluation } from '../sandbox.ts'
import { latency } from './bench-stats.ts'

const size = 345
const limit = 8 * 1024 * 1024
const text = '请描述星空的色彩'
// Generate distinct non-ASCII input per row outside the timed interval.
// Extension A avoids accidental keywords in the planner's seed rules.
const variant: string = isMainThread ? (process.argv[5] ?? 'plain') : workerData.variant
assert.ok(['plain', 'varied', 'mixed'].includes(variant))
const varied = variant !== 'plain'
// Three different lengths, the same number of UTF-8 bytes as 'varied'.
// These are synthetic Chinese fragments, not production transcripts.
const phrases =
  '晴空 微风 落日 云彩 山川 吹过 远方 星光 夜色 流水 浅蓝 深绿 如画 拂过 海面 照映 树林 轻柔 洁白 指尖 山间 鸟语 花香 湖泊 平静 幽远 石桥 静谧 雨滴 庭院 枝头 微光'.split(
    ' ',
  )
const samples = Array.from({ length: size }, (_, i) => {
  if (!varied) return text
  let seed = i + 1
  if (variant === 'mixed') {
    const length = [60, 3850, 20000][i % 3]
    let body = text
    for (let j = 0; j < length; j += 2) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      body += phrases[(seed >>> 8) % phrases.length]
    }
    return body
  }
  const chars = new Uint16Array(7970)
  for (let j = 0; j < chars.length; j++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    chars[j] = 0x3400 + ((seed >>> 8) % 0x1800)
  }
  return text + String.fromCharCode(...chars)
})
const path = '/api/evaluations/run'
const order = (turn: number) => (turn % 2 ? 'SC20260519' : 'SC20260518')
const now = () => Number(process.hrtime.bigint()) / 1e6
const timeout = () => AbortSignal.timeout(30000)
const receive = (worker: Worker) => once(worker, 'message', { signal: timeout() }).then(([value]) => value)

type Client = {
  variant: string
  origin: string
  cookie: string
  lane: number
  sessionId: string
  abortMs: number
  role: 'batch' | 'cancel' | 'chat'
}

async function client({ origin, cookie, lane, role, sessionId, abortMs }: Client) {
  const port = parentPort!
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const send = (endpoint: string, body: string, signal: AbortSignal) =>
    fetch(origin + endpoint, {
      method: 'POST',
      signal,
      redirect: 'error',
      body,
      headers: {
        cookie,
        'Content-Type': 'application/json',
        'X-Bench-Lane': String(lane),
        ...(varied && role !== 'chat' && { 'X-ServiceCat-Report-Encoding': 'gzip' }),
      },
    })
  port.postMessage('ready')
  for (;;) {
    const [turn] = await once(port, 'message', { signal: timeout() })
    if (role === 'chat') {
      const clientMessageId = randomUUID()
      const body = JSON.stringify({ text: '查订单 ' + order(turn), clientMessageId })
      const start = now()
      const result = await send('/api/sessions/' + sessionId + '/messages', body, timeout())
      assert.equal(result.status, 200)
      assert.deepEqual(await result.json(), { ok: true })
      port.postMessage({ start, end: now(), clientMessageId })
      continue
    }
    // Cross-batch leaks, escaped JSON, malformed UTF-8, truncation and a
    // valid JSON prefix missing the last rows must all fail the comparison.
    const tag = String(lane).padStart(2, '0') + '-' + String(turn).padStart(5, '0')
    const model = '🧪' + tag + '\n"\\' + '晴'.repeat(varied ? 0 : 7970) + '完整尾'
    const body = JSON.stringify({ sandbox: { tools: {}, model } })
    if (role === 'cancel') {
      const controller = new AbortController()
      const trigger = once(port, 'message', { signal: timeout() })
      const stopped = assert.rejects(
        send(path, body, AbortSignal.any([controller.signal, timeout()])).then((r) => r.arrayBuffer()),
        { name: 'AbortError' },
      )
      await trigger
      await delay(abortMs)
      const at = now()
      controller.abort()
      await stopped
      port.postMessage({ at })
      continue
    }
    const start = now()
    const response = await send(path, body, timeout())
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /application\/json/i)
    const reader = response.body!.getReader()
    const chunks: Uint8Array[] = []
    let first = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      first ||= now()
      chunks.push(chunk.value)
    }
    const last = now()
    const wire = Buffer.concat(chunks)
    assert.ok(wire.length >= limit * 0.99 && wire.length <= limit, 'Expected 99–100% of 8 MiB')
    const transferred = Number(response.headers.get('content-length'))
    assert.equal(Number(response.headers.get('x-servicecat-report-bytes')), wire.length)
    if (varied) {
      assert.equal(response.headers.get('content-encoding'), 'gzip')
      assert.ok(transferred > 0 && transferred < wire.length)
    } else assert.equal(transferred, wire.length)
    const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(wire)) as SandboxEvaluation[]
    const parsed = now()
    assert.equal(rows.length, size)
    rows.forEach((row, i) => {
      assert.equal(row.id, 'e' + i)
      assert.ok(row.text === samples[i], 'Mismatched sample ' + i)
      assert.equal(row.agentId, 'mia')
      assert.equal(row.actual, 'unknown')
      assert.equal(row.expected, 'unknown')
      assert.equal(row.passed, true)
      assert.equal(row.steps.length, 1)
      const [step] = row.steps
      assert.equal(step.status, 'simulated')
      assert.equal(step.capabilityId, '$model')
      assert.ok(step.result === model, 'Mismatched mock in ' + tag + ' row ' + i)
    })
    port.postMessage({ start, first, last, parsed, transferred, bytes: wire.length })
  }
}

type Trace = { lane: number; marks: number[]; finished?: boolean; closed?: number }

async function main() {
  // This fixture creates a fresh authenticated createApp and checks its
  // persisted sessions, jobs and event journal before removing the database.
  const { benchmark, count, verifyOrder } = await import('./bench-local.ts')
  const waves = count(process.argv[2], 5, 'waves')
  const batches = count(process.argv[3], 2, 'successful batches')
  const abortMs = Number(process.argv[4] ?? 2)
  assert.ok(batches <= 4 && Number.isSafeInteger(abortMs) && abortMs >= 0)
  return benchmark(async ({ origin, cookie, post, server, state }) => {
    const scope = new AsyncLocalStorage<Trace>()
    const clients: Worker[] = []
    let traces: Trace[] = []
    let turn = 0
    let triggered = false
    // Associate concurrent accesses to the same rows with the right HTTP
    // request, including the continuations after each scheduling checkpoint.
    server.prependListener('request', (req, res) => {
      if (req.url !== path) return
      const trace = traces[Number(req.headers['x-bench-lane'])]
      assert.ok(trace && !trace.closed)
      scope.enterWith(trace)
      req.prependOnceListener('end', () => scope.enterWith(trace))
      res.once('close', () => {
        trace.finished = res.writableFinished
        trace.closed = now()
      })
    })
    state.evaluations = Array.from({ length: size }, (_, i) => ({
      id: 'e' + i,
      agentId: 'mia',
      text: samples[i],
      // The first read of expected follows planning. Ignore the second read
      // when the result copies the row, and reads outside the measured route.
      get expected() {
        const trace = scope.getStore()
        if (trace && trace.marks.length === i) {
          trace.marks.push(now())
          if (trace.lane === batches && i === 0) clients[batches].postMessage('cancel')
          if (trace.lane < batches && i === size - 1 && !triggered) {
            triggered = true
            clients[batches + 1].postMessage(turn)
          }
        }
        return 'unknown'
      },
    }))
    const before = structuredClone(state)
    const { id: sessionId } = await post<{ id: string }>('/sessions', { agentId: 'mia', channel: 'chat' })
    const session = state.sessions.find((s) => s.id === sessionId)!
    const firstByte: number[] = [],
      lastByte: number[] = [],
      parsed: number[] = [],
      transferred: number[] = [],
      starts: number[] = [],
      bufferPeak: number[] = [],
      bytes: number[] = []
    const chat: number[] = [],
      gaps: number[] = [],
      afterLastRow: number[] = []
    const computed: number[] = [],
      afterAbort: number[] = [],
      abortDelay: number[] = []
    let finished = 0,
      overlapping = 0,
      chatStarted = 0,
      chatBeforeLastByte = 0
    try {
      for (let lane = 0; lane < batches + 2; lane++) {
        const role = lane < batches ? 'batch' : lane === batches ? 'cancel' : 'chat'
        const data: Client = { variant, origin, cookie, lane, sessionId, role, abortMs }
        clients.push(new Worker(new URL(import.meta.url), { workerData: data }))
      }
      for (const ready of await Promise.all(clients.map(receive))) assert.equal(ready, 'ready')
      // Include one warm-up wave in correctness and side-effect checks only.
      for (turn = 0; turn <= waves; turn++) {
        traces = Array.from({ length: batches + 1 }, (_, lane) => ({ lane, marks: [] }))
        triggered = false
        const results = Promise.all(clients.map(receive))
        // Only this isolate's ArrayBuffers. Workers share RSS, so measuring
        // process RSS would count downloaded and decoded client bodies too.
        if (varied && global.gc) {
          // Buffer backing stores can be released after the GC call returns.
          global.gc()
          await setImmediate()
          global.gc()
          await setImmediate()
        }
        const baseline = varied ? process.memoryUsage().arrayBuffers : 0
        let peak = baseline
        let previous = now(),
          maxGap = 0
        const pulse = () => {
          const time = now()
          maxGap = Math.max(maxGap, time - previous)
          previous = time
          if (varied) peak = Math.max(peak, process.memoryUsage().arrayBuffers)
        }
        const timer = setInterval(pulse, 1)
        try {
          for (let i = 0; i <= batches; i++) clients[i].postMessage(turn)
          const responses = await results
          await setImmediate()
          pulse()
          const message = responses[batches + 1]
          verifyOrder(session, turn, state.tasks[0], order(turn), turn)
          assert.equal(session.messages[turn * 2].clientMessageId, message.clientMessageId)
          assert.equal(state.tasks.length, turn + 1)
          const stopped = traces[batches]
          const abortAt = responses[batches].at
          assert.ok(stopped.closed && stopped.marks.length && abortAt >= stopped.marks[0])
          for (const trace of traces.slice(0, batches)) {
            const result = responses[trace.lane]
            assert.equal(trace.marks.length, size)
            assert.ok(trace.finished && trace.closed)
            if (!turn) continue
            firstByte.push(result.first - result.start)
            lastByte.push(result.last - result.start)
            parsed.push(result.parsed - result.start)
            bytes.push(result.bytes)
            transferred.push(result.transferred)
            afterLastRow.push(trace.closed - trace.marks.at(-1)!)
          }
          if (!turn) continue
          gaps.push(maxGap)
          if (varied) {
            starts.push(baseline)
            bufferPeak.push(peak)
          }
          chat.push(message.end - message.start)
          // Confirm actual overlap, independent of worker start order.
          if (Math.max(...traces.map((t) => t.marks[0])) < Math.min(...traces.map((t) => t.closed!)))
            overlapping++
          const last = Math.max(...responses.slice(0, batches).map((r) => r.last))
          if (message.start < last) chatStarted++
          if (message.end < last) chatBeforeLastByte++
          abortDelay.push(abortAt - stopped.marks[0])
          computed.push(stopped.marks.length)
          afterAbort.push(stopped.marks.filter((t) => t >= abortAt).length)
          if (stopped.finished) finished++
        } finally {
          clearInterval(timer)
        }
      }
      const after = structuredClone(state)
      after.sessions = after.sessions.filter((s) => s.id !== sessionId)
      after.tasks = after.tasks.filter((t) => t.sessionId !== sessionId)
      after.events = after.events.filter((e) => e.sessionId !== sessionId)
      assert.deepEqual(after, before)
      assert.equal(session.messages.length, 2 * (waves + 1))
      assert.equal(session.intents.length, waves + 1)
      return {
        name: 'replay-load',
        variant,
        ...(varied && {
          mainArrayBufferStartBytes: starts,
          mainArrayBufferPeakBytes: bufferPeak,
          gcBeforeWave: !!global.gc,
        }),
        node: process.version,
        waves,
        overlappingWaves: overlapping,
        batchesPerWave: batches + 1,
        rowsPerBatch: size,
        success: {
          status: 200,
          count: bytes.length,
          minBytes: Math.min(...bytes),
          transferredBytes: [Math.min(...transferred), Math.max(...transferred)],
          maxBytes: Math.max(...bytes),
          firstByte: latency(firstByte),
          lastByte: latency(lastByte),
          parsed: latency(parsed),
          lastRowToClose: latency(afterLastRow),
        },
        chat: {
          status: 200,
          latency: latency(chat),
          startedBeforeLastBatchByte: chatStarted,
          beforeLastBatchByte: chatBeforeLastByte,
        },
        eventLoop: { timerMs: 1, maxGapPerWave: latency(gaps) },
        cancellation: {
          requestedMs: abortMs,
          afterFirstRow: latency(abortDelay),
          rowsComputed: computed,
          rowsAfterAbort: afterAbort,
          serverFinished: finished,
        },
        sideEffects: {
          sandbox: { stateUnchanged: true, tasks: after.tasks.length, events: after.events.length },
          chat: {
            sessions: 1,
            replies: waves + 1,
            warmupReplies: 1,
            tasks: state.tasks.length,
            events: state.events.length,
          },
        },
      }
    } finally {
      await Promise.all(clients.map((c) => c.terminate()))
    }
  })
}

if (isMainThread) console.log(JSON.stringify(await main()))
else await client(workerData)
