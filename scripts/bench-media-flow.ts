// node --import tsx scripts/bench-media-flow.ts [--baseline-dir PATH | --full-start] [--runs 3]
// A full ServiceCat instance per trial. Only load a trusted local checkout.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once, on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as tcp, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { WebSocket } from 'ws'

const { values } = parseArgs({
  options: {
    'baseline-dir': { type: 'string' },
    'full-start': { type: 'boolean' },
    runs: { type: 'string', default: '3' },
  },
})
const fullStart = values['full-start']
assert(!fullStart || !values['baseline-dir'], 'Choose only one baseline')
const runs = Number(values.runs)
assert(Number.isInteger(runs) && runs > 0 && runs <= 50)
const host = '127.0.0.1'
const KiB = 1024
const interruptMs = 320
const cases = [
  { name: 'paced', bytes: 32 * KiB, rate: 64 * KiB, consumer: 16 * KiB, source: 32 * KiB },
  { name: 'small', bytes: 32 * KiB, rate: 0, consumer: 0 },
  { name: 'medium', bytes: 256 * KiB, rate: 0, consumer: 0 },
  { name: 'large', bytes: 2 * 1024 * KiB, rate: 0, consumer: 0 },
  { name: 'slow-consumer', bytes: 2 * 1024 * KiB, rate: 0, consumer: 16 * KiB },
  { name: 'slow-link', bytes: 2 * 1024 * KiB, rate: 512 * KiB, consumer: 16 * KiB },
  // The first 8 KiB window ACK takes about 500 ms with this consumer. Allow
  // several samples so that the 320 ms control isn't mistaken for adaptation.
  { name: 'sustained', bytes: 2 * 1024 * KiB, rate: 512 * KiB, consumer: 16 * KiB, interruptMs: 1450 },
  { name: 'short-weak-link', bytes: 32 * KiB, rate: 64 * KiB, consumer: 16 * KiB },
]
// A separate fast consumer exercises the climb to the negotiated cap.
if (fullStart) cases.push({ name: 'fast-consumer', bytes: 256 * KiB, rate: 0, consumer: 256 * KiB })
type Case = (typeof cases)[number]

async function listen(server: Server) {
  server.listen(0, host)
  await once(server, 'listening')
  const a = server.address()
  assert(a && typeof a === 'object')
  return a.port
}

// Rate-limit downstream TCP including WebSocket control frames, leaving the
// client -> server path unthrottled. Never queue a whole clip in the proxy.
function relay(port: number, rate: number) {
  return tcp((down) => {
    const up = connect(port, host)
    const close = () => {
      up.destroy()
      down.destroy()
    }
    for (const sock of [up, down]) {
      sock.setNoDelay(true)
      sock.on('error', close).on('close', close)
    }
    down.pipe(up)
    async function forward() {
      let due = 0
      for await (const bytes of up) {
        for (let at = 0; at < bytes.length; at += 4096) {
          const part = bytes.subarray(at, at + 4096)
          due = Math.max(due, performance.now() - 2) + (part.length * 1000) / rate
          const wait = due - performance.now()
          if (wait > 0) await delay(wait)
          if (down.destroyed) return
          if (!down.write(part)) await once(down, 'drain')
        }
      }
    }
    void forward().catch(close)
  })
}

type Feedback = { initialBytes: number; targetBytes: number; adjustments: number; ackMs?: number }
async function trial(setup: Case, feedback?: Feedback[], largeStart = false) {
  // Isolate the media window from text batching in both arms.
  process.env.SERVICECAT_SIM_PHRASES = '0'
  process.env.SERVICECAT_SIM_PROGRESSIVE = largeStart ? '0' : '1'
  const ackRate = setup.name === 'fast-consumer' ? 32 : 8
  const flow = !!feedback
  const dir = (!flow && values['baseline-dir']) || '.'
  const load = (file: string) => import(pathToFileURL(resolve(dir, 'server', file)).href)
  const { createApp }: typeof import('../server/app.ts') = await load('app.ts')
  const { mountVoice }: typeof import('../server/voice.ts') = await load('voice.ts')
  const token = randomUUID()
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
    { token, id: 'bench', tenant: 'default', autoAnswer: true, agentId: 'mia' },
  ])
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-media-'))
  let start = 0,
    trigger = 0,
    first = 0,
    received = 0,
    read = 0,
    peak = 0,
    atTrigger = 0
  let callId = '',
    clipId = ''
  let interrupt: NodeJS.Timeout | undefined
  let consumer: NodeJS.Timeout | undefined
  const input = Buffer.alloc(setup.bytes)
  const model = createServer((req, res) => {
    req.resume()
    if (req.url === '/v1/audio/transcriptions') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ text: '查订单 SC20260519' }))
      return
    }
    assert.equal(req.url, '/v1/audio/speech')
    assert(!start)
    res.setHeader('Content-Type', 'application/octet-stream')
    start = performance.now()
    // A blocked decoder stops releasing credit. The test client still reads
    // the wire so that control packets can be processed, like the SIM bridge.
    if (setup.consumer)
      consumer = setInterval(() => {
        if (read === received || trigger) return
        read += Math.min(received - read, setup.consumer / ackRate)
        if (flow) send({ type: 'consumed', callId, clipId, bytes: read })
      }, 1000 / ackRate)
    interrupt = setTimeout(() => {
      atTrigger = received - read
      trigger = performance.now()
      // Already captured onset, as in tests/sim.test.ts. Measure the cloud
      // control path, deliberately bypassing the gateway-local cut-off.
      for (let i = 0; i < 4; i++) client.send(Buffer.alloc(640, 17))
    }, setup.interruptMs ?? interruptMs)
    if (!setup.source) return res.end(input)
    // Model a paced stream as a control. The other cases inject one burst.
    const block = setup.source / 32
    let offset = 0
    const timer = setInterval(() => {
      res.write(input.subarray(offset, offset + block))
      offset += block
      if (offset >= input.length) {
        clearInterval(timer)
        res.end()
      }
    }, 1000 / 32)
    res.on('close', () => clearInterval(timer))
  })
  const baseUrl = 'http://' + host + ':' + (await listen(model)) + '/v1'
  const service = await createApp({ dataDir, demos: false, detect: false })
  const { state } = service.store
  state.interruption.mode = 'immediate'
  for (const kind of ['asr', 'tts'] as const)
    state.models.push({
      id: kind,
      kind,
      name: kind,
      model: kind,
      active: true,
      baseUrl,
      hasKey: false,
      stream: false,
      timeoutMs: 15000,
      provider: 'openai',
      maxTokens: 100,
    })
  const server = createServer(service.app)
  const stop = mountVoice(server, service)
  const port = await listen(server)
  const proxy = setup.rate ? relay(port, setup.rate) : undefined
  const address = proxy ? await listen(proxy) : port
  const client = new WebSocket('ws://' + host + ':' + address + '/api/sim/bench/stream', {
    headers: { Authorization: 'Bearer ' + token, ...(flow && { 'X-ServiceCat-Media': 'flow-v1' }) },
    maxPayload: 16384,
    perMessageDeflate: false,
  })
  function send(packet: object) {
    client.send(JSON.stringify(packet))
  }
  const timeout = AbortSignal.timeout(12000)
  try {
    let uploaded = 0
    function upload(limit: number) {
      while (uploaded < Math.min(30, limit)) client.send(Buffer.alloc(640, uploaded++ < 4 ? 17 : 0))
    }
    let window = 0,
      uploadWindow = 0
    for await (const [raw, binary] of on(client, 'message', { close: ['close'], signal: timeout })) {
      if (binary) {
        assert.ok(clipId && start)
        first ||= performance.now()
        assert((raw as Buffer).equals(input.subarray(received, received + raw.length)))
        received += raw.length
        peak = Math.max(peak, received - read)
        continue
      }
      const event = JSON.parse(String(raw))
      if (callId) assert.equal(event.callId, callId)
      switch (event.type) {
        case 'ready':
          send({ type: 'capabilities', pause: true })
          send({ type: 'ring' })
          break
        case 'ringing':
          callId = event.callId
          break
        case 'answer':
          send({ type: 'connected', callId })
          break
        case 'stream':
          assert.equal(!!event.flow, flow, 'unexpected negotiated protocol')
          window = event.flow?.windowBytes ?? 0
          uploadWindow = event.flow?.uploadFrames ?? 30
          upload(uploadWindow)
          break
        case 'captured':
          upload(event.frames + uploadWindow)
          break
        case 'play':
          clipId = event.clipId
          break
        case 'playEnd':
          assert.equal(received, setup.bytes)
          break
        case 'stop': {
          const stopped = performance.now()
          assert.ok(trigger && first && clipId)
          assert.equal(event.clipId, clipId)
          if (feedback) {
            assert(peak <= window && window > 0)
            const data = state.events.find(
              (e) => e.type === 'sim.interrupted' && e.data.clipId === clipId,
            )?.data
            assert(data && data.consumedBytes === read)
            const { initialBytes, targetBytes, adjustments, ackMs } = data
            assert(typeof initialBytes === 'number' && initialBytes === (largeStart ? 8192 : 2048))
            assert(typeof targetBytes === 'number' && targetBytes >= 2048 && targetBytes <= window)
            assert(typeof adjustments === 'number' && Number.isSafeInteger(adjustments) && adjustments >= 0)
            assert(ackMs === undefined || (typeof ackMs === 'number' && ackMs >= 0))
            feedback.push({ initialBytes, targetBytes, adjustments, ackMs })
          }
          return {
            firstMs: first - start,
            stopMs: stopped - trigger,
            interruptMs: trigger - start,
            peakBytes: peak,
            queuedAtInterrupt: atTrigger,
            lateBytes: received - read - atTrigger,
            discardBytes: received - read,
            consumed: read,
            window,
          }
        }
        default:
          assert.fail('unexpected ' + event.type)
      }
    }
    throw Error('connection closed before stop')
  } finally {
    clearInterval(consumer)
    clearTimeout(interrupt)
    client.terminate()
    proxy?.close()
    stop()
    for (const s of [model, server]) {
      s.closeAllConnections()
      s.close()
    }
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

type Sample = Awaited<ReturnType<typeof trial>>
function median(rows: Sample[], key: keyof Sample) {
  const sorted = rows.map((row) => row[key]).sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  return (sorted[i] + sorted[sorted.length - 1 - i]) / 2
}
const result = []
for (const setup of cases) {
  const baseline: Sample[] = [],
    candidate: Sample[] = [],
    baselineFeedback: Feedback[] = [],
    feedback: Feedback[] = []
  for (let i = 0; i < runs; i++) {
    for (const next of i % 2 ? [true, false] : [false, true]) {
      if (next) candidate.push(await trial(setup, feedback))
      else baseline.push(await trial(setup, fullStart ? baselineFeedback : undefined, fullStart))
    }
  }
  const summary = Object.fromEntries(
    (Object.keys(baseline[0]) as (keyof Sample)[]).map((key) => {
      const before = median(baseline, key),
        after = median(candidate, key)
      return [key, { before, after, ratio: after === 0 ? null : before / after }]
    }),
  )
  result.push({ setup, summary, baseline, candidate, feedback, ...(fullStart && { baselineFeedback }) })
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      runs,
      interruptMs,
      baseline: fullStart
        ? 'same-server-adaptive-8192-start'
        : (values['baseline-dir'] ?? 'same-server-legacy-client'),
      result,
    },
    (_, v) => (typeof v === 'number' ? Number(v.toFixed(3)) : v),
    2,
  ),
)
