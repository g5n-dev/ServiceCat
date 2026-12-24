// From a trusted checkout with the baseline in Git history, run
// node scripts/bench-ontology.mjs > docs/benchmarks/ontology-ui.json
// Measures pure knowledge graph layout, excluding React, paint, I/O and index construction.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const baseline = '299adafb926845f8b7ed97fad8984610cd68f37d'
const root = fileURLToPath(new URL('../', import.meta.url))
const file = 'web/KnowledgeStars.tsx'
const widths = [320, 510, 880]
const height = 540
const warmups = 3
const rounds = 13
const layouts = 500

// Both revisions keep the pure graph helpers adjacent to the React component.
// Run their exact bodies without importing the UI or copying a stale benchmark
// implementation. Neither the baseline revision nor its filename is user input.
async function helpers(source) {
  const start = source.indexOf('const other = (e: Edge')
  const end = source.indexOf('\n}', source.indexOf('function sky('))
  assert(start >= 0 && end > start, 'Update the benchmark boundary if graph helpers move')
  const code = stripTypeScriptTypes(source.slice(start, end + 2)) + '\nexport { graph, sky }'
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
}
const before = await helpers(
  execFileSync('git', ['show', baseline + ':' + file], { encoding: 'utf8', cwd: root }),
)
const after = await helpers(readFileSync(new URL('../' + file, import.meta.url), 'utf8'))

function fixture(size, links) {
  const nodes = Array.from({ length: size }, (_, i) => ({ id: String(i) }))
  const edges = Array.from({ length: links }, (_, i) => ({
    id: String(i),
    from: String(i % size),
    to: String((i * 137 + 1 + Math.floor(i / size)) % size),
  })).filter((e) => e.from !== e.to)
  return { nodes, edges }
}

function run(data) {
  const { nodes, edges } = data
  const network = before.graph(data)
  const focusCount = Math.min(nodes.length, 60)
  // Verify positions, identities and path direction at each breakpoint. Count
  // entries read from the sorted fallback index outside the timed loop.
  function inspect(lib) {
    let reads = 0
    const sorted = {
      *[Symbol.iterator]() {
        for (const node of network.sorted) {
          reads++
          yield node
        }
      },
    }
    const layouts = widths.flatMap((w) =>
      nodes.slice(0, focusCount).map((focus) => {
        const { points, lines } = lib.sky({ ...network, sorted }, focus, w, height)
        return {
          points,
          lines: lines.map(({ id, d, active, target }) => ({ id, d, active: active ?? !!target })),
        }
      }),
    )
    return { layouts, reads }
  }
  const a = inspect(before)
  const b = inspect(after)
  assert.deepEqual(b.layouts, a.layouts)
  assert(b.reads <= a.reads)
  function batch(lib) {
    let lineCount = 0
    const cpu = process.cpuUsage()
    const started = performance.now()
    for (let i = 0; i < layouts; i++) {
      const result = lib.sky(network, nodes[i % nodes.length], widths[2], height)
      lineCount += result.lines.length
    }
    const elapsed = performance.now() - started
    const used = process.cpuUsage(cpu)
    assert(lineCount > 0)
    return {
      wallMs: +(elapsed / layouts).toFixed(6),
      cpuMs: +((used.user + used.system) / 1000 / layouts).toFixed(6),
    }
  }
  const samples = { before: [], after: [] }
  for (let i = 0; i < warmups + rounds; i++) {
    for (const key of i % 2 ? ['before', 'after'] : ['after', 'before']) {
      const sample = batch(key === 'before' ? before : after)
      if (i >= warmups) samples[key].push(sample)
    }
  }
  const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(rounds / 2)]
  const summary = (readCount, samples) => ({
    medianMsPerLayout: median(samples.map((x) => x.wallMs)),
    medianCpuMsPerLayout: median(samples.map((x) => x.cpuMs)),
    sortedIndexReadsAcrossChecks: readCount,
    samplesPerLayout: samples,
  })
  return {
    nodes: nodes.length,
    edges: edges.length,
    matchingLayouts: a.layouts.length,
    before: summary(a.reads, samples.before),
    after: summary(b.reads, samples.after),
  }
}
console.log(
  JSON.stringify(
    {
      baseline,
      node: process.version,
      checkWidths: widths,
      timedWidth: widths[2],
      height,
      warmups,
      rounds,
      layoutsPerRound: layouts,
      cases: [run(fixture(51, 96)), run(fixture(2000, 5000))],
    },
    null,
    2,
  ),
)
