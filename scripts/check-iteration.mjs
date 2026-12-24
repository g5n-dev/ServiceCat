import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (name) => JSON.parse(readFileSync(join(process.argv[2], name + '.json'), 'utf8'))
const { original, incremental, packetBytes, intervalMs } = read('realtime')
assert.equal(original.samples.length, 9)
assert.equal(incremental.samples.length, 9)
assert.ok(incremental.median.callToReadMs <= original.median.callToReadMs + intervalMs, 'first PCM drift')
assert.ok(incremental.median.firstDeltaToReadMs < intervalMs, 'adapter waited an audio frame')
assert.ok(incremental.median.peakDecodedQueueBytes <= 2 * packetBytes, 'immediate reader backlogged')
const { result, runs } = read('media')
assert.equal(runs, 3)
assert.equal(result.length, 9)
for (const name of ['slow-consumer', 'slow-link', 'short-weak-link', 'sustained']) {
  const { summary, candidate } = result.find((row) => row.setup.name === name)
  assert.equal(candidate.length, runs)
  assert.ok(summary.peakBytes.after <= 2048, name + ' exceeded one initial window')
  assert.ok(summary.stopMs.after <= 60, name + ' stop control delayed')
  assert.ok(summary.firstMs.after <= summary.firstMs.before + 20, name + ' first packet drift')
}
const tools = read('tools')
assert.equal(tools.verified, true)
for (const { full, summary, stream } of [tools.fresh, tools.reopened]) {
  assert.ok(summary.bytes < full.bytes / 100 && stream.bytes < full.bytes / 100, 'large payload on hot path')
}
const { cases } = read('ontology')
assert.equal(
  cases.reduce((n, c) => n + c.matchingLayouts, 0),
  333,
)
for (const c of cases)
  assert.ok(c.after.medianMsPerLayout <= c.before.medianMsPerLayout * 1.25, 'layout drift')
const { bundles } = read('interactions')
const entryBytes = (bundle) => bundle.assets.reduce((sum, asset) => sum + asset.gzipBytes, 0)
assert.equal(bundles.after.english.length, 1, 'expected one separate English translation chunk')
assert.ok(entryBytes(bundles.after) <= entryBytes(bundles.before), 'compressed default entry grew')
console.log('Realtime, SIM, tool payload, layout and workspace entry checks passed')
