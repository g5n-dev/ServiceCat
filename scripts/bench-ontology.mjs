// Run from a trusted checkout with both references in Git history.
// Measures pure graph layout, excluding React, paint, I/O and index construction.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import * as current from '../web/knowledgeLayout.ts'

const baseline = '299adafb926845f8b7ed97fad8984610cd68f37d'
const previous = '7ccd67f422f943c488654e3155bfefb41eeb2dd1'
const root = fileURLToPath(new URL('../', import.meta.url))
const widths = [320, 510, 880]
const height = 540
const warmups = 3
const rounds = 13
const layouts = 500

// Only the two pinned revisions embed their pure functions in a React file.
// Keep the original point-for-point comparison for those two versions.
async function legacy(commit) {
  const source = execFileSync('git', ['show', commit + ':web/KnowledgeStars.tsx'], {
    encoding: 'utf8',
    cwd: root,
  })
  const start = source.indexOf('const other = (e: Edge')
  const end = source.indexOf('\n}', source.indexOf('function sky('))
  assert(start >= 0 && end > start)
  const code = stripTypeScriptTypes(source.slice(start, end + 2)) + '\nexport { graph, sky }'
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
}
const before = await legacy(baseline)
const prior = await legacy(previous)

function fixture(size, links) {
  const nodes = Array.from({ length: size }, (_, i) => ({ id: String(i), name: '测试设备 ' + i }))
  const edges = Array.from({ length: links }, (_, i) => ({
    id: String(i),
    from: String(i % size),
    to: String((i * 137 + 1 + Math.floor(i / size)) % size),
  })).filter((e) => e.from !== e.to)
  return { nodes, edges }
}

// Independent breadth-first traversal of the raw edges. Do not reuse graph(),
// the bounded selector or its sorting index to decide which nodes should appear.
function reachable(edges, focus) {
  const rows = [{ id: focus.id, level: 0 }]
  const visited = new Set([focus.id])
  for (const { id, level } of rows) {
    if (level >= 2) break
    for (const edge of edges) {
      if (edge.from !== id && edge.to !== id) continue
      const child = edge.from === id ? edge.to : edge.from
      if (visited.has(child)) continue
      visited.add(child)
      rows.push({ id: child, level: level + 1, via: edge, parent: id })
    }
  }
  return rows
}

function checkScene(scene, ordered, width, directOnly) {
  const [inner, outer] = width < 470 ? [4, 6] : width < 650 ? [5, 10] : [7, 14]
  const direct = ordered.filter((item) => item.level === 1).length
  const capacity = Math.min(direct, inner) + outer
  const expected = ordered.slice(0, 1 + (directOnly ? Math.min(capacity, direct) : capacity))
  const { points, labels, lines } = scene
  assert.equal(scene.count, direct)
  assert.deepEqual(
    points.map((p) => p.node.id),
    expected.map((item) => item.id),
  )
  assert.equal(lines.length, expected.length - 1)
  assert.equal(labels.size, expected.length)
  assert.equal(points[0].x, width / 2)
  assert.equal(points[0].y, height / 2)
  assert.ok(labels.get(expected[0].id)?.text)
  const positions = new Map(points.map((p) => [p.node.id, p]))
  for (const [i, point] of points.entries()) {
    const { id, via, level, parent } = expected[i]
    assert.equal(point.level, level)
    assert.ok(point.x >= point.r && point.x <= width - point.r)
    assert.ok(point.y >= point.r && point.y <= height - point.r)
    const label = labels.get(id)
    if (label) {
      const x = label.x + point.x,
        y = label.y + point.y
      assert.ok(x > 0 && x < width && y > 0 && y < height)
      for (const other of points) assert.ok(Math.hypot(x - other.x, y - other.y) > other.r + 6)
    }
    if (!i) continue
    const line = lines[i - 1]
    assert.equal(line.target, id)
    assert.equal(line.parent, level === 2 ? parent : undefined)
    assert.deepEqual(line.edge, via)
    const [move, x, y, curve, cx, cy, ex, ey] = line.d.split(' ')
    assert.equal(move, 'M')
    assert.equal(curve, 'Q')
    assert.ok(Number.isFinite(+cx) && Number.isFinite(+cy))
    // A reversed curve would point to the wrong entity, even with the right ID.
    const a = positions.get(via.from),
      b = positions.get(via.to)
    assert.ok(Math.abs(Math.hypot(x - a.x, y - a.y) - a.r - 5) < 1e-6)
    assert.ok(Math.abs(Math.hypot(ex - b.x, ey - b.y) - b.r - 7) < 1e-6)
  }
}

function run(data) {
  const { nodes, edges } = data
  const focusCount = Math.min(nodes.length, 60)
  const neighbours = nodes.slice(0, focusCount).map((focus) => reachable(edges, focus))
  const versions = { before, previous: prior, after: current }
  const samples = { before: [], previous: [], after: [] }
  const networks = Object.fromEntries(Object.entries(versions).map(([key, lib]) => [key, lib.graph(data)]))
  function inspect(key) {
    let reads = 0
    const lib = versions[key]
    const network = networks[key]
    const sorted = {
      *[Symbol.iterator]() {
        for (const node of network.sorted) {
          reads++
          yield node
        }
      },
    }
    const checks = widths.flatMap((w) =>
      nodes.slice(0, focusCount).map((focus, i) => {
        const scene = lib.sky({ ...network, sorted }, focus, w, height)
        if (key === 'after') {
          checkScene(scene, neighbours[i], w, false)
          assert.deepEqual(scene, lib.sky(network, focus, w, height))
          checkScene(lib.sky({ ...network, sorted }, focus, w, height, true), neighbours[i], w, true)
          return scene.points.length
        }
        return {
          points: scene.points,
          lines: scene.lines.map(({ id, d, active, target }) => ({ id, d, active: active ?? !!target })),
        }
      }),
    )
    return { checks, reads }
  }
  const a = inspect('before')
  const p = inspect('previous')
  const b = inspect('after')
  assert.deepEqual(p.checks, a.checks)
  assert(p.reads <= a.reads)
  assert.equal(b.reads, 0)
  function batch(key) {
    const lib = versions[key]
    const network = networks[key]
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
  const keys = Object.keys(versions)
  for (let i = 0; i < warmups + rounds; i++) {
    for (const key of keys) {
      const sample = batch(key)
      if (i >= warmups) samples[key].push(sample)
    }
    keys.push(keys.shift())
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
    matchingLayouts: a.checks.length,
    checkedTwoHop: b.checks.length,
    checkedDirect: b.checks.length,
    before: summary(a.reads, samples.before),
    previous: summary(p.reads, samples.previous),
    after: summary(b.reads, samples.after),
  }
}
console.log(
  JSON.stringify(
    {
      baseline,
      previous,
      current: 'web/knowledgeLayout.ts',
      matchingLayouts: 'Exact geometry of the two historical versions. Current edges use the raw BFS oracle.',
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
