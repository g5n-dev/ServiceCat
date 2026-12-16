// node --experimental-transform-types --expose-gc scripts/bench-knowledge.ts
// Add --compare /path/to/trusted/older/server/knowledge.ts for a paired run.
// The two implementations use separate disposable databases on the same disk.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { library } from '../server/knowledge.ts'

const size = 3000
const query = '青柠耳机保修'
const at = Date.now()
const policy = {
  id: 'warranty',
  title: query,
  content: query + '三年。',
  keywords: [query],
  sourceUpdatedAt: at - 100 * 86400000,
}
const docs = Array.from({ length: size }, (_, i) =>
  i === 0
    ? policy
    : {
        id: 'other' + i,
        title: '适用范围' + i,
        keywords: [],
        content: '每批次均经过审核，详情可在用户中心查看。'.repeat(12),
      },
)
const median = (times: number[]) => Number([...times].sort((a, b) => a - b)[times.length >> 1].toFixed(3))
const factories: [string, typeof library][] = [['current', library]]
if (process.argv[2] === '--compare') {
  const previous = await import(pathToFileURL(process.argv[3]).href)
  assert.equal(typeof previous.library, 'function')
  factories.unshift(['previous', previous.library])
}
const cleanups: (() => void)[] = []
function fixture([label, open]: [string, typeof library]) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-knowledge-pair-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const writer = open(dir, 'tenant')
  cleanups.push(() => writer.close())
  for (let i = 0; i < size; i += 100) writer.save(docs.slice(i, i + 100), true)
  const reader = open(dir, 'tenant')
  cleanups.push(() => reader.close())
  const initial = reader.search(query, at)
  assert.equal(initial.length, 1)
  assert.equal(initial[0].passage, policy.content)
  const timings = {
    steadyUs: [] as number[],
    draftMs: [] as number[],
    publishMs: [] as number[],
    peerMs: [] as number[],
  }
  function run(round: number) {
    const paused = round % 2 === 0
    const data = { ...policy, pauseWhenDue: paused }
    const change = { ...data, content: '待发布版本' + round }
    global.gc?.()
    writer.save([change], false)
    // A private draft commit cannot invalidate the published answer.
    let t = performance.now()
    const before = reader.search(query, at)
    const draftMs = performance.now() - t
    assert.deepEqual(before, round === -3 || paused ? initial : [])
    t = performance.now()
    writer.save([data], true)
    const publishMs = performance.now() - t
    t = performance.now()
    const actual = reader.search(query, at)
    const peerMs = performance.now() - t
    assert.deepEqual(actual, paused ? [] : initial)
    if (!paused) {
      let correct = 0
      t = performance.now()
      for (let i = 0; i < 1000; i++) {
        const hits = reader.search(query, at)
        if (hits.length === 1 && hits[0].passage === policy.content) correct++
      }
      const elapsed = performance.now() - t
      assert.equal(correct, 1000)
      if (round >= 0) timings.steadyUs.push(elapsed)
    }
    if (round >= 0) {
      timings.draftMs.push(draftMs)
      timings.publishMs.push(publishMs)
      timings.peerMs.push(peerMs)
    }
  }
  return { label, run, timings }
}
try {
  const fixtures = factories.map(fixture)
  for (let round = -3; round < 15; round++) {
    // Alternate within both the suspension and restoration populations.
    const order = round & 2 ? [...fixtures].reverse() : fixtures
    for (const item of order) item.run(round)
  }
  console.log(process.version, process.platform, release(), process.arch, cpus()[0].model, size)
  for (const { label, timings } of fixtures)
    console.log(
      JSON.stringify({
        label,
        median: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, median(v)])),
      }),
    )
} finally {
  for (const fn of cleanups.reverse()) fn()
}
