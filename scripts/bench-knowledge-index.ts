// Run against a trusted baseline checkout. Both readers use the same immutable
// publications. The measured operation includes SQLite journal invalidation.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { library } from '../server/knowledgeLibrary.ts'

const baseline = process.argv[2]
if (!baseline) throw Error('Supply a trusted baseline checkout directory')
const old = (await import(pathToFileURL(resolve(baseline, 'server/knowledge.ts')).href))
  .library as typeof library
const dir = mkdtempSync(join(tmpdir(), 'servicecat-compare-'))
const size = 3000
const now = Date.now()
const writer = library(dir, 'tenant')
const sources = new Map<string, string>()
try {
  for (let offset = 0; offset < size; offset += 100) {
    writer.save(
      Array.from({ length: 100 }, (_, j) => {
        const i = ((offset + j) * 67) % size
        const doc = {
          id: 'guide-' + i,
          title: '耳机保修 ' + i,
          keywords: ['维修', i % 3 ? '退换' : '售后流程'],
          content:
            '耳机保修。' +
            (i % 11 ? '维护网点' : '更换耳机') +
            '，第' +
            i +
            '项。' +
            (i % 13 ? '' : '\n\n维修服务分部'),
          sourceUpdatedAt: now - (i % 20) * 86400000,
          reviewAfterDays: 7,
          pauseWhenDue: i % 5 === 0,
        }
        sources.set(doc.id, doc.content)
        return doc
      }),
      true,
    )
  }
} finally {
  writer.close()
}
const before = old(dir, 'tenant'),
  after = library(dir, 'tenant')
try {
  const queries = [
    '耳机保修',
    '维修',
    '售后流程',
    '维护网点',
    '更换耳机',
    '维修服务分部',
    '耳机',
    '规定',
    '另一个问题',
  ]
  const at = Date.now()
  let checked = 0
  for (const text of queries)
    for (const exact of [false, true])
      for (const time of [at - 86400000 * 100, at, at + 86400000 * 100]) {
        const a = new Map(),
          b = new Map()
        const original = before.search(text, time, a, exact)
        const current = after.search(text, time, b, exact)
        const comparable = current.map(({ location, ...match }, i) => {
          assert.ok(location)
          assert.equal(sources.get(match.id)!.slice(location.start, location.end), match.passage)
          if (original[i]?.location) assert.deepEqual(location, original[i].location)
          return match
        })
        assert.deepEqual(
          original.map(({ location: _location, ...match }) => match),
          comparable,
        )
        assert.deepEqual(a, b)
        checked++
      }
  const search = (lib: typeof before) => lib.search(queries[0], at)
  for (let i = 0; i < 10; i++) {
    search(before)
    search(after)
  }
  const pairs = 41
  const samples = [[], []] as number[][]
  for (let n = 0; n < pairs; n++)
    for (const i of n % 2 ? [0, 1] : [1, 0]) {
      const lib = i ? after : before
      const start = performance.now()
      const hits = search(lib)
      samples[i].push(performance.now() - start)
      assert.equal(hits.length, 5)
    }
  const [original, current] = samples.map((values) => {
    const sorted = values.toSorted((a, b) => a - b)
    return { p50Ms: sorted[20], p95Ms: sorted[38], samplesMs: values }
  })
  console.log(
    JSON.stringify(
      { node: process.version, documents: size, checked, pairs, query: queries[0], original, current },
      (_, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v),
      2,
    ),
  )
} finally {
  after.close()
  before.close()
  rmSync(dir, { recursive: true, force: true })
}
