// Recalculate the README numbers without installing dependencies or starting a service.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { results, httpOrder } = JSON.parse(readFileSync(new URL('local.json', import.meta.url), 'utf8'))
assert.equal(Object.keys(results).length, 18)
assert.equal(new Set(httpOrder).size, 12)
const runs = [1, 2, 3]
function median(values) {
  assert.ok(values.length % 2 === 1 && values.every(Number.isFinite))
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}
function summary(rows, keys) {
  return Object.fromEntries(keys.map((key) => [key, median(rows.map((row) => row[key]))]))
}
const http = {}
for (const condition of [1, 16, 64, 'multi']) {
  const multi = condition === 'multi'
  const rows = runs.map((i) => {
    const id = i + '-' + condition
    assert.ok(httpOrder.includes(id))
    const row = results[id]
    assert.equal(row.client, 'child process')
    assert.equal(row.concurrency, multi ? 16 : condition)
    assert.equal(row.calls, 400)
    assert.equal(row.verified, multi ? 1200 : 400)
    if (multi) assert.deepEqual(row.nested, { turns: 400, completed: 800, waitingApproval: 400 })
    for (const stage of ['create', 'partial', 'messages']) assert.equal(row[stage].n, 400)
    return row.messages
  })
  http[condition] = summary(rows, ['requestsPerSecond', 'p50Ms', 'p95Ms', 'p99Ms'])
}
console.table(http)

const browser = {}
for (const action of ['order', 'toDesk', 'toCustomer']) {
  const rows = runs.map((i) => {
    const row = results['browser-' + i]
    assert.deepEqual(row.verified, { sessions: 4, tasks: 116, messages: 456 })
    const sample = row[action === 'order' ? 'automatic' : 'human'].results[action].visible
    assert.equal(sample.n, 100)
    return sample
  })
  browser[action] = summary(rows, ['p50Ms', 'p95Ms', 'p99Ms'])
}
console.table(browser)

const asr = runs.map((i) => {
  const row = results['asr-' + i]
  assert.equal(row.verified, 15)
  assert.equal(row.samplesMs.length, row.verified)
  assert.equal(median(row.samplesMs), row.medianMs)
  assert.equal(Math.max(...row.samplesMs), row.maxMs)
  return row
})
console.table({
  whisper: { verified: asr.reduce((n, row) => n + row.verified, 0), ...summary(asr, ['medianMs']) },
})
