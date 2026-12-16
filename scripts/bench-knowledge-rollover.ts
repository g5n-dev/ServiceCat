// node --experimental-transform-types --expose-gc scripts/bench-knowledge-rollover.ts
// Add --compare /path/to/trusted/older/server/knowledge.ts for a paired run.
// Report writes separately. Exclude seeding and post-read validation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { library } from '../server/knowledge.ts'

const size = 3000
const changes = 513
const warmup = 2
const rounds = 8
const steady = 500
const query = '青柠耳机保修'
// Unique two-character lookup keys let us check every affected passage without
// conflating the cost of rebuilding the index with large candidate sets.
const docs = Array.from({ length: size }, (_, i) => ({
  id: 'article-' + i,
  title: i ? String.fromCharCode(0x4e00 + i, 0x7000 + i) : query,
  keywords: [] as string[],
  content: '每批次均经过审核，详情可在用户中心查看。'.repeat(12),
}))
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return Number(value.toFixed(3))
}
const factories: [string, typeof library][] = [['current', library]]
if (process.argv.length > 2) {
  assert.ok(
    process.argv.length === 4 && process.argv[2] === '--compare',
    'Expected --compare /path/to/older/server/knowledge.ts',
  )
  const previous = await import(pathToFileURL(process.argv[3]).href)
  assert.equal(typeof previous.library, 'function')
  factories.unshift(['previous', previous.library])
}
const cleanups: (() => void)[] = []
function fixture([label, open]: [string, typeof library]) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-knowledge-rollover-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const writer = open(dir, 'tenant')
  cleanups.push(() => writer.close())
  assert.equal(writer.save(docs, true), true)
  const reader = open(dir, 'tenant')
  cleanups.push(() => reader.close())
  const initial = reader.search(query)
  assert.equal(initial.length, 1)
  assert.equal(initial[0].passage, docs[0].content)
  const sentinel = docs.at(-1)!
  const unchanged = reader.search(sentinel.title)
  assert.equal(unchanged[0]?.passage, sentinel.content)
  let prior = initial[0].liveRevision
  // Public save() rejects duplicate IDs. Simulate both workloads on the same
  // SQL path, one commit each, with all revision and journal triggers enabled.
  const update = writer.db.prepare(`UPDATE articles SET draft=?,live=?,publishedHash=?,
    updatedAt=?,publishedAt=?,freshnessAt=? WHERE id=?`)
  const revision = writer.db.prepare('SELECT liveRevision FROM articles WHERE id=?')
  const samples = {
    repeated: { writeMs: [] as number[], firstMs: [] as number[], steadyUs: [] as number[] },
    distinct: { writeMs: [] as number[], firstMs: [] as number[], steadyUs: [] as number[] },
  }
  function run(mode: keyof typeof samples, round: number) {
    const before = reader.indexVersion
    const expected: string[] = []
    const now = Date.now()
    const writing = performance.now()
    writer.db.exec('BEGIN IMMEDIATE')
    try {
      for (let i = 0; i < changes; i++) {
        const key = mode === 'repeated' ? 0 : i
        const doc = docs[key]
        const content = doc.content + '修订 ' + mode + ' ' + round + ' ' + i
        const raw = JSON.stringify({ ...doc, content })
        const hash = createHash('sha256').update(content).digest('hex')
        assert.equal(update.run(raw, raw, hash, now, now, now, doc.id).changes, 1)
        expected[key] = content
      }
      writer.db.exec('COMMIT')
    } catch (error) {
      writer.db.exec('ROLLBACK')
      throw error
    }
    const writeMs = performance.now() - writing
    global.gc?.()
    let start = performance.now()
    const first = reader.search(query, now)
    const firstMs = performance.now() - start
    assert.equal(reader.indexVersion, before + changes)
    assert.equal(first.length, 1)
    assert.equal(first[0].passage, expected[0])
    assert.ok(first[0].liveRevision && first[0].liveRevision !== prior)
    prior = first[0].liveRevision
    let correct = 0
    start = performance.now()
    for (let i = 0; i < steady; i++) {
      const hits = reader.search(query, now)
      if (hits.length === 1 && hits[0].passage === expected[0] && hits[0].liveRevision === prior) correct++
    }
    const steadyUs = ((performance.now() - start) * 1000) / steady
    assert.equal(correct, steady)
    for (const [i, passage] of expected.entries()) {
      const doc = docs[i]
      const hits = reader.search(doc.title, now)
      assert.equal(hits.length, 1)
      assert.equal(hits[0].id, doc.id)
      assert.equal(hits[0].passage, passage)
      assert.equal(hits[0].liveRevision, revision.get(doc.id)?.liveRevision)
    }
    assert.deepEqual(reader.search(sentinel.title, now), unchanged)
    if (round >= 0) {
      samples[mode].writeMs.push(writeMs)
      samples[mode].firstMs.push(firstMs)
      samples[mode].steadyUs.push(steadyUs)
    }
  }
  return { label, run, samples }
}

try {
  const fixtures = factories.map(fixture)
  for (let round = -warmup; round < rounds; round++) {
    const order = round & 1 ? [...fixtures].reverse() : fixtures
    for (const mode of ['repeated', 'distinct'] as const) {
      for (const item of order) item.run(mode, round)
    }
  }
  console.log(process.version, process.platform, release(), process.arch, cpus()[0].model, {
    size,
    changes,
    warmup,
    rounds,
    steady,
    gc: !!global.gc,
    sqlite: process.versions.sqlite,
  })
  for (const { label, samples } of fixtures) {
    for (const [mode, { writeMs, firstMs, steadyUs }] of Object.entries(samples)) {
      console.log(
        JSON.stringify({
          label,
          mode,
          median: { writeMs: median(writeMs), firstMs: median(firstMs), steadyUs: median(steadyUs) },
        }),
      )
    }
  }
} finally {
  for (const fn of cleanups.reverse()) fn()
}
