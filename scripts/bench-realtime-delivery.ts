// Loopback transport comparison only. There is no SIM, paid model or player.
// Load the old adapter only from a local revision you trust.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import { realtimeTurn } from '../server/realtime.ts'
import { pcmWave } from '../server/pcm.ts'

if (!process.argv[2]) throw Error('Supply a trusted baseline checkout directory')
const prior = (await import(pathToFileURL(resolve(process.argv[2], 'server/realtime.ts')).href))
  .realtimeTurn as typeof realtimeTurn
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await once(server, 'listening')
const addr = server.address()
assert.ok(addr && typeof addr !== 'string')
process.env.SERVICECAT_REALTIME_URL = 'ws://127.0.0.1:' + addr.port + '/?model=fixture'
process.env.SERVICECAT_REALTIME_KEY = 'fixture'

const frames = 30,
  intervalMs = 20,
  packetBytes = 960
const part = Buffer.alloc(packetBytes).toString('base64')
let issued = 0
async function issue(ws: WebSocket) {
  ws.send(
    JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: '你好' }),
  )
  issued = performance.now()
  for (let i = 0; i < frames; i++) {
    if (i) await wait(intervalMs)
    ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: part }))
  }
  ws.send(JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: '你好' }))
  ws.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
}
server.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const { type } = JSON.parse(String(raw))
    if (type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }))
    if (type === 'response.create') void issue(ws)
  })
})
const ms = (value: number) => +value.toFixed(3)
async function run(adapter: typeof realtimeTurn) {
  const input = pcmWave(6400)
  const signal = AbortSignal.timeout(5000)
  const start = performance.now()
  const reply = await adapter(input, signal, 'openai', [], true, undefined, 'early')
  let first = 0,
    bytes = 0
  const write = async (data: Buffer) => {
    if (!bytes) first = performance.now()
    bytes += data.length
  }
  if ('stream' in reply) await reply.stream.pump(signal, write)
  else if ('parts' in reply) for (const part of reply.parts) await write(part)
  else throw Error('Expected raw PCM')
  const end = performance.now()
  assert.equal(bytes, packetBytes * frames)
  assert.ok(issued > start && first >= issued)
  return {
    callToReadMs: ms(first - start),
    firstDeltaToReadMs: ms(first - issued),
    callToEndMs: ms(end - start),
    peakDecodedQueueBytes: 'stream' in reply ? reply.stream.peakBytes() : reply.bytes,
  }
}
type Sample = Awaited<ReturnType<typeof run>>
function summarize(samples: Sample[]) {
  const median = Object.fromEntries(
    (Object.keys(samples[0]) as (keyof Sample)[]).map((key) => [
      key,
      samples.map((x) => x[key]).sort((a, b) => a - b)[Math.floor(samples.length / 2)],
    ]),
  )
  return { median, samples }
}
try {
  const original: Sample[] = [],
    incremental: Sample[] = []
  for (let pair = 0; pair <= 9; pair++) {
    const tests = [
      [prior, original],
      [realtimeTurn, incremental],
    ] as const
    for (const [adapter, samples] of pair % 2 ? [...tests].reverse() : tests) {
      const sample = await run(adapter)
      if (pair) samples.push(sample)
    }
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        mode: 'local WebSocket, immediate transcript, no player',
        frames,
        intervalMs,
        packetBytes,
        original: summarize(original),
        incremental: summarize(incremental),
      },
      null,
      2,
    ),
  )
} finally {
  for (const ws of server.clients) ws.terminate()
  server.close()
}
