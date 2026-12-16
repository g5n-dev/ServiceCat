// node --experimental-transform-types --expose-gc scripts/bench-discovery.ts
// In-memory data only. Hold the original scan window and requested group ID
// constant. Without last, discoverIntents aggregates all buckets before it
// checks the ID. With last, it can skip unrelated topics before hashing them.
// Append --compare /path/to/older/server/discoverIntents.ts to compare two
// trusted checkouts using the same group and a loopback WebSocket echo.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpus, release } from 'node:os'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { defaultDiscovery as config } from '../intentDiscovery.ts'
import { discoverIntents } from '../server/discoverIntents.ts'
import { seed } from '../server/seed.ts'
import type { Session, State } from '../shared.ts'

const now = Date.UTC(2026, 1, 1)
const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]

function dataset(size: number, topics: number) {
  const state = seed(false)
  const sessions: Session[] = Array.from({ length: 3 }, (_, i) => ({
    id: 's' + i,
    name: 'fixture',
    agentId: 'mia',
    status: 'active',
    channel: 'chat',
    createdAt: now - size,
    updatedAt: now,
    messages: [],
    intents: [],
  }))
  state.sessions = sessions
  for (let i = 0; i < size; i++) {
    const s = sessions[i % sessions.length]
    // Ten extra observations of the initial topic ensure it is retained
    // even if hundreds of other topics pass the inclusion thresholds.
    const key = i < size - 10 ? i % topics : 0
    const text = '如何激活星光' + String.fromCharCode(0x6000 + (key >> 7), 0x6000 + (key & 127)) + '权益'
    const id = 'm' + i,
      createdAt = now - size + i
    s.messages.push(
      { id, role: 'user', text, createdAt },
      { id: 'r' + i, turnId: id, role: 'assistant', text: '已答复', createdAt },
    )
    s.intents.push({
      id: 'i' + i,
      messageId: id,
      type: 'unknown',
      status: 'unknown',
      confidence: 0,
      risk: 'low',
      revision: 1,
      entities: {},
      createdAt,
    })
  }
  return state
}

async function benchmark(previous?: typeof discoverIntents, client?: WebSocket) {
  console.log(process.version, process.arch, process.platform, release(), cpus()[0].model)
  for (const [size, topics] of [
    [3000, 2872],
    [20128, 20000],
    [20128, 64],
    [20128, 1],
  ]) {
    const state = dataset(size, topics)
    const report = discoverIntents(state, config, now)
    if (previous) assert.deepEqual(previous(state, config, now), report)
    const group = report.groups[0]
    assert.equal(report.scanned, size)
    assert.equal(group.count, Math.ceil((size - 10) / topics) + 10)
    assert.ok(group.samples.every((sample) => sample.messageId !== 'm0'))
    const base = { revision: 1, config, reviews: [] }
    const full: State = { ...state, intentDiscovery: base }
    const focused: State = {
      ...state,
      intentDiscovery: { ...base, last: { ...report, at: now, source: 'manual', config } },
    }
    const timings: number[][] = [[], []]
    const roundTrips: number[][] = [[], []]
    const baseline = previous ?? discoverIntents
    const context = previous ? focused : full
    const frame = Buffer.alloc(640)
    for (let i = -2; i < 7; i++) {
      for (const variant of i % 2 ? [0, 1] : [1, 0]) {
        global.gc?.()
        const echo = client && once(client, 'message', { signal: AbortSignal.timeout(5000) })
        frame.writeInt32LE(i * 2 + variant)
        const sent = performance.now()
        client?.send(frame)
        const start = performance.now()
        const result = variant
          ? discoverIntents(focused, config, now, group.id)
          : baseline(context, config, now, group.id)
        const elapsed = performance.now() - start
        if (echo) {
          const [bytes] = await echo
          const rtt = performance.now() - sent
          assert.deepEqual(bytes, frame)
          if (i >= 0) roundTrips[variant].push(Number(rtt.toFixed(2)))
        }
        assert.deepEqual(result.groups, [group])
        if (i >= 0) timings[variant].push(Number(elapsed.toFixed(2)))
      }
    }
    // An edit outside the five examples must still invalidate the group.
    state.sessions[0].messages[0].text = '其他不同问法'
    const a = baseline(context, config, now, group.id)
    const b = discoverIntents(focused, config, now, group.id)
    assert.deepEqual(a.groups, b.groups)
    assert.equal(b.groups[0].count, group.count - 1)
    assert.notEqual(b.groups[0].evidence, group.evidence)
    console.log(
      JSON.stringify({
        size,
        topics,
        medianMs: { [previous ? 'previous' : 'all']: median(timings[0]), focused: median(timings[1]) },
        ...(client && { echoMedianMs: roundTrips.map(median), roundTrips }),
        timings,
      }),
    )
  }
}

if (process.argv[2] === '--compare') {
  const previous = await import(pathToFileURL(process.argv[3]).href)
  assert.equal(typeof previous.discoverIntents, 'function')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  server.on('connection', (peer) => peer.on('message', (data) => peer.send(data)))
  const client = new WebSocket('ws://127.0.0.1:' + address.port)
  try {
    await once(client, 'open')
    await benchmark(previous.discoverIntents, client)
  } finally {
    client.terminate()
    server.close()
  }
} else await benchmark()
