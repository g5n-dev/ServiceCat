import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { simMedia } from '../server/simMedia.ts'
import { pacing, raceOnset } from '../tests/simPreemptionFixture.ts'

const baseline = process.argv[2]
if (!baseline)
  throw Error('Usage: node --import tsx scripts/bench-voice-preemption.ts /path/to/baseline-checkout')
const previous: typeof simMedia = (await import(pathToFileURL(resolve(baseline, 'server/simMedia.ts')).href))
  .simMedia
const engines = { baseline: previous, current: simMedia }
type Result = Awaited<ReturnType<typeof raceOnset>>
const samples: Record<keyof typeof engines, Result[]> = { baseline: [], current: [] }
const order = Object.keys(engines) as (keyof typeof engines)[]
for (let i = 0; i <= 5; i++) {
  for (const key of order) {
    const sample = await raceOnset(engines[key], true)
    if (i) samples[key].push(sample)
  }
  order.reverse()
}

function stats(runs: Result[]) {
  function median(field: 'onsetToAudioMs' | 'endpointToCommitMs') {
    const sorted = runs.map((r) => r[field]).sort((a, b) => a - b)
    return Number(sorted[Math.floor(runs.length / 2)].toFixed(3))
  }
  return {
    onsetToAudioMs: median('onsetToAudioMs'),
    endpointToCommitMs: median('endpointToCommitMs'),
    beforeEndpoint: runs.filter((r) => r.beforeEndpoint).length,
    cancels: runs.reduce((total, r) => total + r.cancels, 0),
    pcmBytesPerTurn: runs[0].pcmBytes,
  }
}
console.log(
  JSON.stringify(
    {
      warmupsPerEngine: 1,
      runsPerEngine: samples.current.length,
      node: process.version,
      ...pacing,
      scope:
        'SIM frame admission to loopback provider. Medians exclude warmups. No cloud inference or handset.',
      baseline: stats(samples.baseline),
      current: stats(samples.current),
      samples,
    },
    null,
    2,
  ),
)
