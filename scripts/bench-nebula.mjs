// Optional paired comparison against the first nebula implementation.
// Run from a checkout with the recorded feature commit in local Git history.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import * as after from '../web/knowledgeLayout.ts'

const reference = 'cafb5f24eeed2aeb194e3e9d544454d7a0e3c9e2'
const original = execFileSync('git', ['show', reference + ':web/knowledgeLayout.ts'], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  encoding: 'utf8',
})
const before = await import(
  'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(original)).toString('base64')
)

// Two regular graphs match bench-ontology. The mixed fixtures add parallel
// links, high degree nodes, variable label lengths and supplementary characters.
function fixture(size, links, mixed = false) {
  let seed = size * 15 + 7
  const pick = () => String((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % size)
  const names = ['🦋🌟测试🐯', '中文 / 取件', '维修登记', '123456789号', 'ABCeee😀']
  const nodes = Array.from({ length: size }, (_, i) => ({
    id: String(i),
    name: mixed ? (names[i % names.length] + 'n' + i).repeat((i % 6) + 1) : '测试设备 ' + i,
  }))
  const edges = Array.from({ length: links }, (_, i) => ({
    id: String(i),
    from: mixed ? pick() : String(i % size),
    to: mixed ? pick() : String((i * 137 + 1 + Math.floor(i / size)) % size),
  })).filter((e) => e.from !== e.to)
  return { nodes, edges }
}

let checks = 0
function compare(data, sizes, limit) {
  const old = before.graph(data)
  const current = after.graph(data)
  assert.deepEqual(current, old)
  for (const [w, h] of sizes)
    for (const node of data.nodes.slice(0, limit)) {
      for (const direct of [false, true]) {
        assert.deepEqual(after.sky(current, node, w, h, direct), before.sky(old, node, w, h, direct))
        checks++
      }
    }
}
const trials = [fixture(51, 96), fixture(2000, 5000), fixture(345, 3500, true)]
for (const data of trials)
  compare(
    data,
    [
      [320, 540],
      [510, 540],
      [880, 540],
    ],
    60,
  )
const sizes = [
  [238, 435],
  [276, 435],
  [390, 600],
  [469, 540],
  [470, 540],
  [640, 420],
  [649, 540],
  [650, 540],
  [780, 540],
  [946, 570],
  [1500, 780],
]
for (const n of [3, 9, 11, 23, 29, 37, 53, 67, 411]) compare(fixture(n, n * 7, true), sizes, 18)
assert.equal(checks, 3908)

const warmups = 3,
  rounds = 13,
  batchSize = 500
function measure(data) {
  const network = before.graph(data)
  function batch(lib) {
    const begin = performance.now()
    let lines = 0
    for (let n = 0; n < batchSize; n++)
      lines += lib.sky(network, data.nodes[n % data.nodes.length], 880, 540).lines.length
    const elapsed = performance.now() - begin
    assert(lines > 0)
    return +((elapsed / batchSize) * 1000).toFixed(3)
  }
  const original = [],
    optimized = []
  for (let i = 0; i < warmups + rounds; i++) {
    const [x, y] = i % 2 ? [before, after] : [after, before]
    const v = batch(x),
      w = batch(y)
    if (i < warmups) continue
    original.push(i % 2 ? v : w)
    optimized.push(i % 2 ? w : v)
  }
  const summarize = (samplesUs) => ({
    medianUs: samplesUs.toSorted((a, b) => a - b)[Math.floor(rounds / 2)],
    samplesUs,
  })
  return {
    nodes: data.nodes.length,
    edges: data.edges.length,
    before: summarize(original),
    after: summarize(optimized),
  }
}
console.log(
  JSON.stringify(
    {
      reference,
      node: process.version,
      checks,
      warmups,
      rounds,
      batchSize,
      viewport: [880, 540],
      cases: trials.map(measure),
    },
    null,
    2,
  ),
)
