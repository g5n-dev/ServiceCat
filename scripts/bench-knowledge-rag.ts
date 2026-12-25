// No network. Passing a directory explicitly enables the optional BQ run.
// Only aggregate results are emitted, never public test rows or embeddings.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Match } from '../knowledge.ts'
import { knowledgeGraph } from '../server/knowledgeGraph.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { library } from '../server/knowledgeLibrary.ts'
import { recallKnowledge } from '../server/knowledgeRecall.ts'
import { ontology } from '../server/ontology.ts'
import { seed } from '../server/seed.ts'

// Optional trusted baseline, unpacked with git archive. The same immutable
// data is indexed independently, so counting and vector optimizations are
// included in the before/after measurements.
const root = process.argv[3]
const control: typeof makeIndex = root
  ? (await import(pathToFileURL(resolve(root, 'server/knowledgeIndex.ts')).href)).makeIndex
  : makeIndex
const oldLibrary: typeof library = root
  ? (await import(pathToFileURL(resolve(root, 'server/knowledgeLibrary.ts')).href)).library
  : library
type Query = { text: string; id: string }
type Search = (query: string) => Match[]
const repetitions = 5
function quantile(samples: number[], p: number) {
  return samples.toSorted((a, b) => a - b)[Math.ceil(p * samples.length) - 1]
}
function compare(rows: Query[], fallback: Search, combined: Search) {
  function run(search: Search) {
    const times: number[] = []
    const ranks = rows.map(({ text, id }) => {
      const start = performance.now()
      const hits = search(text)
      times.push((performance.now() - start) * 1000)
      return hits.slice(0, 5).findIndex((h) => h.id === id) + 1
    })
    return { ranks, p50Us: quantile(times, 0.5), p95Us: quantile(times, 0.95) }
  }
  // Warm both paths, then alternate the first one measured. The same frozen
  // expectations must hold on every iteration, independently of warmup.
  const before = run(fallback).ranks
  const after = run(combined).ranks
  const batches = Array.from({ length: repetitions }, (_, i) => {
    const sample =
      i % 2
        ? { combined: run(combined), fallback: run(fallback) }
        : { fallback: run(fallback), combined: run(combined) }
    assert.deepEqual(sample.fallback.ranks, before)
    assert.deepEqual(sample.combined.ranks, after)
    return sample
  })
  function summary(lane: 'fallback' | 'combined', ranks: number[]) {
    const timings = batches.map((b) => ({ p50Us: b[lane].p50Us, p95Us: b[lane].p95Us }))
    return {
      first: ranks.filter((v) => v === 1).length,
      fifth: ranks.filter(Boolean).length,
      mrr5: ranks.reduce((sum, pos) => sum + (pos ? 1 / pos : 0), 0) / rows.length,
      p50Us: quantile(
        timings.map((t) => t.p50Us),
        0.5,
      ),
      p95Us: quantile(
        timings.map((t) => t.p95Us),
        0.5,
      ),
      timings,
    }
  }
  return {
    n: rows.length,
    fallback: summary('fallback', before),
    combined: summary('combined', after),
    gainedAt5: after.filter((v, i) => v && !before[i]).length,
    lostAt5: before.filter((v, i) => v && !after[i]).length,
  }
}

function bq(root: string, graph: ReturnType<typeof knowledgeGraph>) {
  const load = (name: string) => JSON.parse(readFileSync(join(root, name + '.json'), 'utf8'))
  const model = load('selected-vectors')
  assert.equal(model.threshold, 0.88, 'Use the frozen model produced by bench-knowledge-bq.ts')
  const tenant = makeIndex('tenant', model)
  const platform = makeIndex('platform')
  const baseline = control('tenant', model)
  assert.equal(tenant.semanticStatus(), 'private')
  const heldOut: [string, string, number][] = load('test')
  const pairs = heldOut.filter((pair) => pair[2] === 1)
  assert.equal(heldOut.length, 2224)
  assert.equal(pairs.length, 914)
  const rows = pairs.map(([text, title], i) => {
    const id = String(i)
    for (const index of [tenant, baseline])
      index.index(id, { id, title, keywords: [], content: '—' }, { freshnessAt: 0, publishedAt: 0 })
    return { id, text }
  })
  return {
    source: 'https://huggingface.co/datasets/mteb/BQ/tree/3b4fd209dbf361fa5be8344772729b93ca6af5b7',
    threshold: model.threshold,
    scope: 'Recorded positive partner only, same private pack, empty platform and no manual links',
    ...compare(
      rows,
      (q) => baseline.search(q, 0, { found: false }, 'hybrid'),
      (q) => recallKnowledge(q, 0, { found: false }, tenant, platform, graph).hits,
    ),
  }
}

const dir = mkdtempSync(join(tmpdir(), 'servicecat-rag-'))
const local = library(dir, 'tenant')
const shared = library(dir, 'platform')
const previous = oldLibrary(dir, 'tenant')
function synthetic(graph: ReturnType<typeof knowledgeGraph>) {
  const db = local.db
  const n = 1000
  const docs = Array.from({ length: n }, (_, i) => ({
    id: 'guide-' + i,
    title: '服务点' + String(i).padStart(4, '0'),
    content: '凭预约记录到店办理。',
    keywords: [],
  }))
  local.save(docs, true)
  const identities = new Map(local.list(true).map((r) => [r.id, r.entityId!]))
  const entity = (i: number) => identities.get(docs[i].id)!
  const key = (i: number) => i.toString(16).padStart(32, '0')
  const node = db.prepare(
    "INSERT INTO ontology_nodes(id,type,name,nameKey,description,revision) VALUES(?,'concept',?,?, '',?)",
  )
  const edge = db.prepare(
    "INSERT INTO ontology_edges(id,type,origin,target,description,revision) VALUES(?,?,?,?, '',?)",
  )
  let edges = 0
  function connect(type: string, from: string, to: string) {
    edge.run(key(++edges), type, from, to, key(0))
  }
  const names: Query[] = []
  db.exec('BEGIN')
  for (let i = 0; i < 250; i++) {
    for (const j of [i, i + 250]) {
      const text = (j === i ? '青云' : '白石') + j + '站'
      node.run(key(j), text, text, key(0))
      names.push({ text, id: docs[i].id })
    }
    connect('references', key(i), entity(i))
    connect('synonym', key(i + 250), key(i))
  }
  for (let i = 1; i < n; i++) connect('references', entity(0), entity(i))
  for (let i = 1; i <= 501; i++) connect('references', entity(i), entity(0))
  db.exec('COMMIT')
  assert.equal(edges, 2000)
  const now = Date.now()
  const fallback: Search = (q) => previous.search(q, now, { found: false }, 'hybrid')
  const combined: Search = (q) =>
    recallKnowledge(q, now, { found: false }, local.snapshot(), shared.snapshot(), graph).hits
  const start = performance.now()
  const hotHub = graph.search('', [entity(0)])
  const buildAndFirstSearchMs = performance.now() - start
  assert.equal(hotHub.length, 16)
  assert.ok(hotHub.every((hit) => hit.truncated))
  assert.equal(new Set(hotHub.map((h) => h.entityId)).size, 16)
  let probes = 0
  graph.search('', [entity(0)], (id) => {
    if (id === entity(0)) return true
    probes++
    return false
  })
  assert.equal(probes, 128)
  const exact = compare(
    docs.map(({ title, id }) => ({ text: title, id })),
    fallback,
    combined,
  )
  const anchors = compare(names, fallback, combined)
  assert.equal(exact.fallback.first, n)
  assert.equal(exact.combined.first, n)
  assert.equal(anchors.fallback.first, 0)
  assert.equal(anchors.combined.first, names.length)
  for (const { text } of names) assert.equal(combined('非会员' + text).length, 0)
  return {
    documents: n,
    nodes: names.length,
    edges,
    hub: { links: n - 1, emitted: hotHub.length, missProbes: probes, buildAndFirstSearchMs },
    exact,
    anchors,
    unmatchedQualifiers: names.length,
  }
}
try {
  ontology(local.db, seed(false), local.catalog, shared.catalog, () => {})
  const graph = knowledgeGraph(local.db)
  const published = process.argv[2] ? bq(process.argv[2], graph) : undefined
  const result = {
    node: process.version,
    control: root ? 'independent archive' : 'same version, fallback mode',
    repetitions,
    synthetic: synthetic(graph),
    bq: published ?? { skipped: true },
  }
  console.log(JSON.stringify(result, (_, v) => (typeof v === 'number' ? Number(v.toFixed(6)) : v), 2))
} finally {
  previous.close()
  shared.close()
  local.close()
  rmSync(dir, { recursive: true, force: true })
}
