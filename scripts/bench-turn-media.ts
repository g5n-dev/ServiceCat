import assert from 'node:assert/strict'
import { appendPcm } from '../server/pcm.ts'
import { turnsInSample } from '../performanceSamples.ts'
import { buildTurns } from '../turns.ts'

// Frozen 93b3f77 conversion and drilldown paths. No audio devices, network or model calls.
function upsample(input: Buffer) {
  const samples = input.length / 2
  const output = Buffer.alloc(Math.floor(samples * 1.5) * 2)
  for (let i = 0; i < output.length / 2; i++) {
    const at = Math.floor((i * 2) / 3)
    const a = input.readInt16LE(2 * at)
    const b = input.readInt16LE(2 * Math.min(samples - 1, at + 1))
    output.writeInt16LE(Math.round(a + ((b - a) * ((i * 2) % 3)) / 3), 2 * i)
  }
  return output
}

function compare<T>(before: () => T, after: () => T) {
  assert.deepEqual(before(), after())
  for (let i = 0; i < 7; i++) {
    before()
    after()
  }
  const times = [[], []] as number[][]
  const paths = [before, after]
  for (let i = 0; i < 41; i++) {
    for (const k of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now()
      paths[k]()
      times[k].push(performance.now() - start)
    }
  }
  const [baseline, optimized] = times.map((samples) => {
    const sorted = samples.toSorted((a, b) => a - b)
    return { p50Ms: sorted[20], p95Ms: sorted[38], samplesMs: samples }
  })
  return { baseline, optimized, medianRatio: baseline.p50Ms / optimized.p50Ms }
}
function encode(seconds: number) {
  const source = Buffer.alloc(seconds * 32000)
  for (let i = 0; i < source.length; i++) source[i] = (i * i + i * 91) & 255
  const result = compare(
    () => {
      const pcm = upsample(source)
      const packets = []
      for (let i = 0; i < pcm.length; i += 4800) packets.push(pcm.subarray(i, i + 4800).toString('base64'))
      return packets
    },
    () => {
      const packets: string[] = []
      appendPcm(source, 24000, (b64) => packets.push(b64))
      return packets
    },
  )
  return { seconds, ...result }
}
function drilldown() {
  const sample = { time: 120000, elapsedMs: 5000 }
  const sessions = Array.from({ length: 1000 }, (_, i) => ({
    id: 's' + i,
    name: 's' + i,
    messages: Array.from({ length: 50 }, (_, j) => ({
      id: 'u' + i + '-' + j,
      role: 'user',
      createdAt: i * 50 + j,
      text: 'input',
    })),
    intents: [],
  }))
  const events = Array.from({ length: 3000 }, (_, i) => ({
    sessionId: 's' + (i % 1000),
    data: { turnId: 'u' + (i % 1000) + '-' + (i % 50) },
    traceId: 't' + i,
    type: 'tts.completed',
    time: i < 2997 ? i : 119999,
  }))
  const state = { sessions, tasks: [], events } as unknown as Parameters<typeof turnsInSample>[0]
  const within = (n: number) => n > sample.time - sample.elapsedMs && n <= sample.time
  const legacy = () =>
    buildTurns(state)
      .filter(
        (t) =>
          !t.input.inherited &&
          !t.session.simulation?.sandbox &&
          (within(t.input.createdAt) || t.events.some((e) => within(e.time))),
      )
      .map(({ session, input, ordinal }) => ({ name: session.name, id: input.id, text: input.text, ordinal }))
  const current = () => turnsInSample(state, sample)
  assert.equal(current().length, 3)
  return {
    sessions: sessions.length,
    turns: 50000,
    events: events.length,
    matches: 3,
    ...compare(legacy, current),
  }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      baseline: '93b3f77',
      warmup: 7,
      alternatingPairs: 41,
      pcm: [encode(1), encode(20)],
      drilldown: drilldown(),
    },
    null,
    2,
  ),
)
