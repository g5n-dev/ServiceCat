// Run from the repository root after npm ci. The two inputs stay in memory.
// Pass two local files with the same schema to inspect a different pair of runs.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { parseEvidence } from '../../server/evidenceInput.ts'
import { assemble, compare } from '../../server/evidenceLink.ts'

const paths = process.argv.slice(2)
if (paths.length !== 0 && paths.length !== 2)
  throw new Error('Usage: node --import tsx docs/examples/compare.mjs [baseline.csv candidate.csv]')

function batch(label, index) {
  const path = paths[index] ?? new URL('./eval-' + label.toLowerCase() + '.csv', import.meta.url)
  const parsed = parseEvidence(readFileSync(path, 'utf8'), { format: 'auto', unit: 'ms' })
  const result = assemble(
    undefined,
    label,
    parsed.rows.map((data) => ({ data })),
    'example',
  )
  if (result.errors.length)
    throw new Error(label + ' has invalid records. Check field mappings in Layered evaluation.')
  return result.next
}
const report = compare(batch('A', 0), batch('B', 1))
const metrics = report.metrics.filter((m) => m.a.n || m.b.n)
console.log('A = %d, B = %d, matched = %d', report.a.length, report.b.length, report.matches.length)
const round = (n) => (n === undefined ? '—' : Number(n.toFixed(2)))
const delta = (a, b) => (a === undefined || b === undefined ? '—' : round(b - a))
console.table(
  metrics.map(({ key, unit, a, b, pairedA: x, pairedB: y }) => ({
    metric: key,
    unit,
    nA: a.n,
    nB: b.n,
    pairs: x.n,
    'A paired': round(x.value),
    'B paired': round(y.value),
    'B − A': delta(x.value, y.value),
    'A P95': round(x.p95),
    'B P95': round(y.p95),
    ΔP95: delta(x.p95, y.p95),
  })),
)
console.log('Differences for % metrics are percentage points. Missing evidence is shown as —.')
if (!paths.length) {
  const metric = (key) => metrics.find((m) => m.key === key)
  assert.equal(report.matches.length, 3)
  for (const [key, a, b, n] of [
    ['cer', 12.5, 0, 3],
    ['primary', 100, 100, 3],
    ['intent', 66.67, 100, 3],
    ['interrupted', 66.67, 66.67, 3],
    ['interruptAccuracy', 33.33, 100, 3],
    ['miss', 50, 0, 2],
    ['falseAlarm', 100, 0, 1],
    ['playStartMs', 460, 355, 2],
  ]) {
    const { pairedA: x, pairedB: y } = metric(key)
    assert.deepEqual([round(x.value), round(y.value), x.n, y.n], [a, b, n, n], key)
  }
  const time = metric('playStartMs')
  assert.deepEqual(
    [round(time.a.value), time.b.value, time.pairedA.p95, time.pairedB.p95],
    [326.67, 355, 680, 500],
  )
}
