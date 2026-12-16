// node --experimental-transform-types --expose-gc scripts/bench-knowledge-publish.ts --compare <trusted prior server/knowledge.ts>
// A 20 ms PCM16 frame is queued immediately before each synchronous release.
// The local echo measures event-loop blocking, not ASR or device latency.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { library } from '../server/knowledge.ts'

const size = 100,
  rounds = 15,
  warmup = 3,
  now = Date.now()
const docs = Array.from({ length: size }, (_, i) => ({
  id: 'policy-' + i,
  title: String.fromCharCode(0x5000 + i, 0x6000 + i),
  keywords: [] as string[],
  content: Array.from({ length: 12 }, (_, j) => '第' + j + '项售后服务请携带对应设备和购买凭证。').join(''),
  pauseWhenDue: true,
  reviewAfterDays: 5,
  sourceUpdatedAt: now - 9 * 86400000,
}))
function median(values: number[]) {
  return Number([...values].sort((a, b) => a - b)[values.length >> 1].toFixed(3))
}
const cleanup: (() => void)[] = []
function sample(label: string, open: typeof library) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-publish-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = open(dir, 'tenant')
  cleanup.push(() => store.close())
  assert.equal(store.save(docs, true), true)
  const times: number[] = [],
    echo: number[] = [],
    filters: number[] = []
  let prior = ''
  return {
    label,
    times,
    echo,
    filters,
    async run(round: number, client: WebSocket) {
      const data = docs.map((doc) => ({
        ...doc,
        content: doc.content + doc.title + '调整批次为' + (round + warmup) + '。',
      }))
      const quote = data[0].content.slice(docs[0].content.length)
      assert.equal(store.save(data, false), true)
      const items = store.list(true).map(({ id, revision }) => ({ id, revision: revision! }))
      assert.equal(items.length, size)
      const version = store.indexVersion
      global.gc?.()
      const packet = Buffer.alloc(640, round + warmup)
      const pending = once(client, 'message', { signal: AbortSignal.timeout(5000) })
      const sent = performance.now()
      client.send(packet)
      const start = performance.now()
      const ok = store.release(items)
      const elapsed = performance.now() - start
      const [bytes] = await pending
      const rtt = performance.now() - sent
      assert.deepEqual(bytes, packet)
      assert.equal(ok, true)
      assert.equal(store.indexVersion, version + size)
      const filter = store.promptFilter()
      const line = '适用标准。' + quote
      const before = performance.now()
      let correct = 0
      for (let i = 0; i < 500; i++) if (filter.filterCopies(line, now) === '适用标准。') correct++
      const us = ((performance.now() - before) * 1000) / 500
      assert.equal(correct, 500)
      assert.equal(filter.filterCopies(prior, now), prior)
      prior = quote
      for (const doc of data) {
        assert.deepEqual(store.search(doc.title, now), [])
        const hits = store.search(doc.title, doc.sourceUpdatedAt)
        assert.equal(hits.length, 1)
        assert.equal(hits[0].passage, doc.content)
      }
      if (round >= 0) {
        times.push(elapsed)
        echo.push(rtt)
        filters.push(us)
      }
    },
  }
}

const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await once(server, 'listening')
server.on('connection', (peer) => peer.on('message', (data) => peer.send(data)))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const client = new WebSocket('ws://127.0.0.1:' + address.port)
try {
  await once(client, 'open')
  const arms = []
  if (process.argv[2] === '--compare') {
    const previous = await import(pathToFileURL(process.argv[3]).href)
    assert.equal(typeof previous.library, 'function')
    arms.push(sample('previous', previous.library))
  }
  arms.push(sample('current', library))
  console.log(process.version, process.arch, process.platform, release(), cpus()[0].model, {
    size,
    rounds,
    warmup,
    gc: !!global.gc,
    sqlite: process.versions.sqlite,
  })
  for (let round = -warmup; round < rounds; round++)
    for (const arm of round % 2 ? arms : [...arms].reverse()) await arm.run(round, client)
  for (const { label, times, echo, filters } of arms)
    console.log(
      JSON.stringify({ label, publishMs: median(times), echoMs: median(echo), filterUs: median(filters) }),
    )
} finally {
  client.terminate()
  server.close()
  for (const dispose of cleanup.reverse()) dispose()
}
