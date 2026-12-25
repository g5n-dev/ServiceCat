// node --expose-gc --import tsx scripts/bench-vector-index.ts /path/to/trusted/da74ea9
// Measure complete semanticIndex.search calls, including topic parsing, encoding,
// scoring and materializing results. No lexical search, graph, network or I/O.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { semanticIndex } from '../server/knowledgeEmbedding.ts'

const root = process.argv[2]
if (!root || !global.gc) throw Error('Supply a trusted baseline checkout and use node --expose-gc')
const baseline = 'da74ea9331c49aa187b13937f4a9f24964d5ffac'
const file = (name: string) => resolve(root, 'server', name + '.ts')
for (const [name, digest] of Object.entries({
  knowledgeEmbedding: 'b2d44ebf4d8263b99216046f098b17ef75fffdc63642ae223bfa9f3b18dc812e',
  knowledgeQuery: 'fc9d55ceeea63f9c587c00755890b8844394a59d7ee97597df31b041a50d66a4',
}))
  assert.equal(
    createHash('sha256')
      .update(readFileSync(file(name)))
      .digest('hex'),
    digest,
    name,
  )
const before: typeof semanticIndex = (await import(pathToFileURL(file('knowledgeEmbedding')).href))
  .semanticIndex
const dimensions = 512,
  labels = 1500,
  warmup = 4,
  batches = 16,
  queries = 128
type Lane = 'sparse' | 'composite' | 'dense' | 'singleton'
function fixture(lane: Lane) {
  let seed = 8123
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  const names = Array.from({ length: labels }, (_, i) =>
    lane === 'singleton' ? '型号' + String(i).padStart(4, '0') : '查' + String.fromCharCode(0x5400 + i),
  )
  const vectors: Record<string, number[]> = {}
  names.forEach((name, i) => {
    const weights = Array<number>(dimensions).fill(0)
    if (lane === 'dense') {
      for (let j = 0; j < dimensions; j++) weights[j] = random() * 2 - 1
    } else {
      for (let j = 0; j <= i % 4; j++) {
        let k
        do k = Math.floor(random() * dimensions)
        while (weights[k] !== 0)
        weights[k] = random() * 2 - 1
      }
    }
    vectors[name] = weights
  })
  return { names, pack: { version: 1, threshold: 0.75, vectors } }
}
function memory() {
  global.gc!()
  global.gc!()
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers
}
function percentile(values: number[], fraction: number) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]
}
function compare(lane: Lane) {
  const { names, pack } = fixture(lane)
  // Both singleton implementations complete in microseconds. Give them
  // longer batches so a short descheduling event cannot dominate the run.
  const perBatch = lane === 'singleton' ? queries * 16 : queries
  function build(make: typeof semanticIndex) {
    const initial = memory()
    const start = performance.now()
    const index = make<number>(pack)
    names.forEach((name, i) => index.add(i, [name]))
    const buildMs = performance.now() - start
    assert.equal(index.status(), 'private')
    const retainedBytes = memory() - initial
    return { index, buildMs, retainedBytes, us: [] as number[], meansUs: [] as number[] }
  }
  const old = build(before),
    current = build(semanticIndex)
  const inputs = lane === 'composite' ? names.map((name, i) => name + names[(i + 131) % names.length]) : names
  inputs.forEach((name, id) => {
    const expected = old.index.search(name)
    if (lane !== 'composite') assert.ok(expected.has(id))
    assert.deepEqual([...current.index.search(name)], [...expected])
  })
  let delivered = 0
  for (let round = 0; round < warmup + batches; ++round) {
    const texts = Array.from({ length: perBatch }, (_, i) => inputs[((round * perBatch + i) * 67) % labels])
    let expected
    for (const run of round % 2 ? [old, current] : [current, old]) {
      let hits = 0,
        elapsed = 0
      for (const text of texts) {
        const start = performance.now()
        const results = run.index.search(text)
        const us = (performance.now() - start) * 1000
        hits += results.size
        if (round >= warmup) {
          run.us.push(us)
          elapsed += us
        }
      }
      if (round >= warmup) run.meansUs.push(elapsed / perBatch)
      if (expected !== undefined) assert.equal(expected, hits)
      else expected = hits
    }
    if (round >= warmup) delivered += expected!
  }
  const summary = ({ us, meansUs, retainedBytes, buildMs }: typeof old) => ({
    buildMs,
    retainedBytes,
    p50Us: percentile(us, 0.5),
    p95Us: percentile(us, 0.95),
    meansUs,
  })
  const original = summary(old),
    updated = summary(current)
  return {
    lane,
    perBatch,
    checked: labels,
    delivered,
    original,
    updated,
    p50Speedup: original.p50Us / updated.p50Us,
  }
}
console.log(
  JSON.stringify(
    {
      baseline,
      node: process.version,
      platform: process.arch,
      dimensions,
      labels,
      batches,
      warmup,
      scope:
        'Synthetic private packs, 1–4 signed weights or dense. Retained heap + arrayBuffers after explicit GC is approximate.',
      results: [compare('sparse'), compare('composite'), compare('dense'), compare('singleton')],
    },
    (_, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v),
    2,
  ),
)
