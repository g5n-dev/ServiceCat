// node --import tsx scripts/bench-realtime-fragments.ts
// Fixed decoded PCM backlog, same media SDK, actual binary localhost WebSocket
// and cumulative ACKs in both arms. No cloud model, OS player, or SIM hardware.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { createDownlink } from '../sdk/media-flow/index.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { realtimeStream } from '../server/realtimeStream.ts'

const base = 'da74ea9331c49aa187b13937f4a9f24964d5ffac'
const rounds = 15
const windowBytes = 2048
const pcm = Buffer.alloc(64000)
for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 43 + (i >> 5)) % 251

// Count unique backing storage referenced during the pre-attach window.
// This is neither heap usage nor RSS. The large independent views are a stress case.
function retained(input: typeof realtimeInput, backingBytes: number) {
  const q = input()
  const backing = new Set<ArrayBufferLike>()
  for (let i = 0; i < 100; i++) {
    const frame = Buffer.allocUnsafeSlow(backingBytes).subarray(0, 640)
    frame.fill(i)
    q.push(frame)
  }
  let seen = 0
  q.attach({
    push(frame) {
      assert.equal(frame[0], seen++)
      backing.add(frame.buffer)
    },
    finish: () => assert.fail(),
  })
  assert.equal(seen, 100)
  q.close()
  return [...backing].reduce((n, buf) => n + buf.byteLength, 0)
}

async function sample(
  build: typeof realtimeStream,
  fragmentBytes: number,
  server: WebSocketServer,
  url: string,
) {
  const connected = once(server, 'connection')
  const peer = new WebSocket(url, { perMessageDeflate: false })
  const [[socket]] = (await Promise.all([connected, once(peer, 'open')])) as [[WebSocket], unknown]
  const output: Buffer[] = []
  let bytes = 0,
    first = 0
  const signal = AbortSignal.timeout(5000)
  const downlink = createDownlink({
    windowBytes,
    signal,
    write: (data) =>
      new Promise<void>((resolve, reject) => socket.send(data, (err) => (err ? reject(err) : resolve()))),
  })
  peer.on('message', (part, binary) => {
    assert.ok(binary && Buffer.isBuffer(part))
    if (!bytes) first = performance.now()
    bytes += part.length
    output.push(part)
    if (bytes % windowBytes === 0 || bytes === pcm.length) peer.send(String(bytes))
  })
  const acked = new Promise<void>((resolve, reject) => {
    const timeout = () => reject(signal.reason)
    signal.addEventListener('abort', timeout, { once: true })
    socket.on('message', (raw) => {
      const offset = Number(raw)
      assert.ok(downlink.consumed(offset))
      if (offset === pcm.length) {
        signal.removeEventListener('abort', timeout)
        resolve()
      }
    })
  })
  try {
    const q = build({ pause: () => assert.fail(), resume: () => assert.fail(), cancel: () => assert.fail() })
    const start = performance.now()
    for (let i = 0; i < pcm.length; i += fragmentBytes) q.push(pcm.subarray(i, i + fragmentBytes))
    q.end({ status: 'completed', bytes: pcm.length, text: 'ok' })
    const [total] = await Promise.all([q.reader.pump(signal, (part) => downlink.send(part)), acked])
    const elapsedMs = performance.now() - start
    assert.equal(output[0].length, fragmentBytes)
    assert.deepEqual(Buffer.concat(output), pcm)
    assert.equal(total, pcm.length)
    assert.equal(q.reader.peakBytes(), pcm.length)
    assert.equal(downlink.stats().peakBytes, windowBytes)
    return { writes: output.length, firstMs: first - start, elapsedMs }
  } finally {
    socket.terminate()
    peer.terminate()
  }
}

type Sample = Awaited<ReturnType<typeof sample>>
function summary(samples: Sample[]) {
  const median = (key: keyof Sample) =>
    samples.map((r) => r[key]).sort((a, b) => a - b)[Math.floor(rounds / 2)]
  return { writes: median('writes'), firstMs: median('firstMs'), elapsedMs: median('elapsedMs'), samples }
}

const dir = mkdtempSync(join(tmpdir(), 'sc-frames-'))
const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false })
try {
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = 'ws://127.0.0.1:' + address.port
  // Both reference modules have no imports. Do not load a moving baseline.
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  async function load(name: string) {
    const path = join(dir, name)
    writeFileSync(path, execFileSync('git', ['show', base + ':server/' + name]))
    return import(pathToFileURL(path).href)
  }
  const old = await load('realtimeStream.ts')
  const oldInput = await load('realtimeInput.ts')
  const handshake = [648, 8192, 65536].map((backingBytes) => ({
    backingBytes,
    frames: 100,
    before: retained(oldInput.realtimeInput, backingBytes),
    after: retained(realtimeInput, backingBytes),
  }))
  const scenarios = []
  for (const fragmentBytes of [960, 240, 64, 16]) {
    const versions = [old.realtimeStream, realtimeStream]
    const batches: Sample[][] = [[], []]
    for (let i = -2; i < rounds; i++) {
      for (const arm of i % 2 ? [1, 0] : [0, 1]) {
        const row = await sample(versions[arm], fragmentBytes, server, url)
        if (i >= 0) batches[arm].push(row)
      }
    }
    const [before, after] = batches.map(summary)
    assert.ok(after.writes <= before.writes)
    scenarios.push({ fragmentBytes, before, after })
  }
  console.log(
    JSON.stringify(
      {
        base,
        node: process.version,
        rounds,
        windowBytes,
        bytes: pcm.length,
        scope:
          'Prequeued PCM through media SDK and loopback WebSocket, measured through final ACK. Handshake is independent view retention in bytes.',
        scenarios,
        handshake,
      },
      (_, v) => (typeof v === 'number' ? +v.toFixed(4) : v),
      2,
    ),
  )
} finally {
  for (const peer of server.clients) peer.terminate()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
