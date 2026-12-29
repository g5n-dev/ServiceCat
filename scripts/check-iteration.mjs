import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (name) => JSON.parse(readFileSync(join(process.argv[2], name + '.json'), 'utf8'))
const engines = read('voice-engines')
assert.equal(engines.cancellationChecked, true)
assert.equal(engines.scenarios.length, 5)
for (const { name, before, after } of engines.scenarios) {
  assert.deepEqual(before.callsPerBatch, after.callsPerBatch)
  assert.equal(after.batches.length, 9)
  // Allow timer noise, but never spend another 1% of a 20 ms packet on routing.
  assert.ok(after.p95Us <= before.p95Us + 200, name + ' voice routing p95 drift')
}
const { original, incremental, packetBytes, intervalMs } = read('realtime')
assert.equal(original.samples.length, 9)
assert.equal(incremental.samples.length, 9)
assert.ok(incremental.median.callToReadMs <= original.median.callToReadMs + intervalMs, 'first PCM drift')
assert.ok(incremental.median.firstDeltaToReadMs < intervalMs, 'adapter waited an audio frame')
assert.ok(incremental.median.peakDecodedQueueBytes <= 2 * packetBytes, 'immediate reader backlogged')
function checkMedia(file, scenarios, delay) {
  const { result, runs, isolatedGateway, onsetDelayMs } = read(file)
  assert.equal(runs, 3)
  assert.equal(isolatedGateway, true)
  assert.equal(onsetDelayMs, delay)
  for (const name of scenarios) {
    const { summary, candidate } = result.find((row) => row.setup.name === name)
    assert.equal(candidate.length, runs)
    const label = file + '/' + name
    const samples = candidate.map(({ stopMs, lateBytes, commits, commitMs }) => ({
      stopMs,
      lateBytes,
      commits,
      commitMs,
    }))
    console.log(label, JSON.stringify(samples))
    assert.ok(
      candidate.every((row) => row.commits === 1),
      label + ' should commit onset and stop together',
    )
    assert.ok(summary.peakBytes.after <= 2048, label + ' exceeded one initial window')
    assert.ok(summary.stopMs.after <= 60, label + ' stop control delayed to ' + summary.stopMs.after + ' ms')
    assert.ok(summary.firstMs.after <= summary.firstMs.before + 20, label + ' first packet drift')
  }
  return result.length
}
assert.equal(checkMedia('media', ['slow-consumer', 'slow-link', 'short-weak-link', 'sustained'], 0), 9)
assert.equal(checkMedia('media-blocked', ['sustained'], 80), 1)
const tools = read('tools')
assert.equal(tools.verified, true)
for (const { full, summary, stream } of [tools.fresh, tools.reopened]) {
  assert.ok(summary.bytes < full.bytes / 100 && stream.bytes < full.bytes / 100, 'large payload on hot path')
}
const rag = read('knowledge-rag').synthetic
for (const lane of [rag.exact, rag.anchors]) {
  assert.equal(lane.combined.first, lane.n)
  assert.ok(lane.combined.p95Us <= lane.fallback.p95Us + 1000, 'RAG added over 1 ms at p95')
}
assert.equal(rag.unmatchedQualifiers, 500)
assert.equal(rag.hub.emitted, 16)
assert.equal(rag.hub.missProbes, 128)
const reads = read('agent-reads')
assert.equal(reads.selectedOn.length, 53)
assert.equal(reads.validation.tasks, 11)
assert.equal(reads.validation.expectedReads, 36)
assert.ok(
  reads.validation.fullyCovered >= 9 && reads.validation.executedReads >= 34,
  'retail coverage dropped',
)
const { control, current } = read('turn-protection')
assert.equal(current.batches.length, 9)
for (const key of ['firstUs', 'turnUs']) {
  assert.ok(current[key] <= control[key] + 1000, key + ' added over 1 ms to the simulated turn')
}
const { cases } = read('ontology')
assert.equal(
  cases.reduce((n, c) => n + c.matchingLayouts, 0),
  333,
)
for (const c of cases) {
  assert.equal(c.checkedTwoHop, c.matchingLayouts)
  assert.equal(c.checkedDirect, c.matchingLayouts)
  assert.equal(c.after.sortedIndexReadsAcrossChecks, 0)
  assert.ok(c.after.medianMsPerLayout <= c.before.medianMsPerLayout * 1.25, 'layout drift')
}
for (const name of ['dialogue', 'dialogue-motion', 'dialogue-nested', 'dialogue-nested-motion']) {
  const replay = read(name)
  const nested = name.includes('-nested')
  assert.equal(replay.effects, name.endsWith('-motion'))
  assert.equal(replay.turns, nested ? 200 : 500)
  assert.equal(replay.events, 3000)
  assert.equal(replay.steps, nested ? 4480 : 4000)
  if (nested) {
    const { tasks, archived, mounted, buttons, twoFramesAfterSelect } = replay.schedule
    assert.equal(tasks, 800)
    assert.equal(archived, 80)
    assert.equal(mounted, 3)
    assert.equal(buttons, 12)
    assert.equal(twoFramesAfterSelect.n, 20)
    const { n, p50Ms, p95Ms, maxMs } = replay.schedule.selectionAndLayout
    assert.equal(n, 40)
    assert.ok([p50Ms, p95Ms, maxMs].every(Number.isFinite))
    assert.ok(0 <= p50Ms && p50Ms <= p95Ms && p95Ms <= maxMs)
  }
  assert.ok(replay.mounted > 0 && replay.mounted <= 37, 'replay lost its visible window')
  assert.equal(replay.openingMs.length, 3)
  assert.equal(replay.twoFramesAfterStep.n, 36)
  const { freshMs, openMs } = replay.nodeBackgroundUpdates
  assert.equal(openMs.n, 22)
  assert.ok(openMs.p50Ms < freshMs.p50Ms, 'unrelated events rebuilt the open replay')
}
const { bundles } = read('interactions')
const entryBytes = (bundle) => bundle.assets.reduce((sum, asset) => sum + asset.gzipBytes, 0)
assert.equal(bundles.after.english.length, 1, 'expected one separate English translation chunk')
assert.ok(entryBytes(bundles.after) <= entryBytes(bundles.before), 'compressed default entry grew')
console.log(
  'Realtime, SIM, knowledge retrieval, retail, turn latency, tool payload, layout, replay, nested schedules and workspace entry checks passed',
)
