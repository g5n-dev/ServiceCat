// node --import tsx scripts/bench-media-flow.ts [--baseline-dir PATH [--same-policy] | --full-start] [--runs 3]
// A full ServiceCat instance per trial. Only load a trusted local checkout.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { Reception } from './bench-media-gateway.ts'

const { values } = parseArgs({
  options: {
    'baseline-dir': { type: 'string' },
    'full-start': { type: 'boolean' },
    'same-policy': { type: 'boolean' },
    scenario: { type: 'string' },
    'onset-delay-ms': { type: 'string', default: '0' },
    runs: { type: 'string', default: '3' },
  },
})
const fullStart = values['full-start']
const samePolicy = values['same-policy']
assert(!samePolicy || values['baseline-dir'], 'Supply --baseline-dir to compare the same adaptive policy')
assert(!fullStart || !values['baseline-dir'], 'Choose only one baseline')
const runs = Number(values.runs)
assert(Number.isInteger(runs) && runs > 0 && runs <= 50)
const onsetDelayMs = Number(values['onset-delay-ms'])
assert(Number.isInteger(onsetDelayMs) && onsetDelayMs >= 0 && onsetDelayMs <= 500)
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
export type Case = (typeof cases)[number]

async function listen(server: Server) {
  server.listen(0, host)
  await once(server, 'listening')
  const a = server.address()
  assert(a && typeof a === 'object')
  return a.port
}

type Feedback = { initialBytes: number; targetBytes: number; adjustments: number; ackMs?: number }
async function trial(setup: Case, feedback?: Feedback[], largeStart = false, dir = '.') {
  // Isolate the media window from text batching in both arms.
  process.env.SERVICECAT_SIM_PHRASES = '0'
  process.env.SERVICECAT_SIM_PROGRESSIVE = largeStart ? '0' : '1'
  const flow = !!feedback
  const load = (file: string) => import(pathToFileURL(resolve(dir, 'server', file)).href)
  const { createApp }: typeof import('../server/app.ts') = await load('app.ts')
  const { mountVoice }: typeof import('../server/voice.ts') = await load('voice.ts')
  const token = randomUUID()
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
    { token, id: 'bench', tenant: 'default', autoAnswer: true, agentId: 'mia' },
  ])
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-media-'))

  const gateway = new Worker(new URL('./bench-media-gateway.ts', import.meta.url), {
    workerData: { setup, token, interruptMs, flow },
  })
  try {
    const [baseUrl] = await once(gateway, 'message')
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

    try {
      // Keep durability visible alongside device timing. Optionally stall the
      // second onset observer to reproduce a blocked server deterministically.
      let onsets = 0,
        commits = 0,
        commitMs = 0,
        durableAt = 0,
        blocked = false
      service.store.commitListeners?.add((events, ms) => {
        const onset = events.some((e) => e.type === 'audio.speech.started')
        if (onset) onsets++
        if (onsets !== 2 || (!onset && !events.some((e) => e.type === 'sim.interrupted'))) return
        commits++
        commitMs += ms
        durableAt = performance.now()
        if (onset && onsetDelayMs)
          blocked = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, onsetDelayMs) === 'timed-out'
      })
      const port = await listen(server)
      const received = once(gateway, 'message', { signal: AbortSignal.timeout(16000) })
      gateway.postMessage(port)
      const [{ clipId, trigger, ...sample }] = (await received) as [Reception]
      if (feedback) {
        const read = sample.consumed
        const data = state.events.find((e) => e.type === 'sim.interrupted' && e.data.clipId === clipId)?.data
        assert(data && data.consumedBytes === read)
        const { initialBytes, targetBytes, adjustments, ackMs } = data
        assert(typeof initialBytes === 'number' && initialBytes === (largeStart ? 8192 : 2048))
        assert(typeof targetBytes === 'number' && targetBytes >= 2048 && targetBytes <= sample.window)
        assert(typeof adjustments === 'number' && Number.isSafeInteger(adjustments) && adjustments >= 0)
        assert(ackMs === undefined || (typeof ackMs === 'number' && ackMs >= 0))
        feedback.push({ initialBytes, targetBytes, adjustments, ackMs })
      }

      if (onsetDelayMs) assert(blocked && onsets === 2, 'second onset observer did not block')
      return { ...sample, commits, commitMs, durableMs: durableAt ? durableAt - trigger : 0 }
    } finally {
      stop()
      server.closeAllConnections()
      server.close()
      service.close()
    }
  } finally {
    await gateway.terminate()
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
if (values.scenario)
  assert(
    cases.some((c) => c.name === values.scenario),
    'unknown media scenario',
  )
for (const setup of cases) {
  if (values.scenario && setup.name !== values.scenario) continue
  const baseline: Sample[] = [],
    candidate: Sample[] = [],
    baselineFeedback: Feedback[] = [],
    feedback: Feedback[] = []
  for (let i = 0; i < runs; i++) {
    for (const next of i % 2 ? [true, false] : [false, true]) {
      if (next) candidate.push(await trial(setup, feedback))
      else
        baseline.push(
          await trial(
            setup,
            fullStart || samePolicy ? baselineFeedback : undefined,
            fullStart,
            values['baseline-dir'],
          ),
        )
    }
  }
  const summary = Object.fromEntries(
    (Object.keys(baseline[0]) as (keyof Sample)[]).map((key) => {
      const before = median(baseline, key),
        after = median(candidate, key)
      return [key, { before, after, ratio: after === 0 ? null : before / after }]
    }),
  )
  result.push({
    setup,
    summary,
    baseline,
    candidate,
    feedback,
    ...((fullStart || samePolicy) && { baselineFeedback }),
  })
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      isolatedGateway: true,
      samePolicy,
      onsetDelayMs,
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
