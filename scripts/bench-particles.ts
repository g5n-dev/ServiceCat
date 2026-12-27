import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { makeCloud, paintCloud } from '../web/voiceParticles.ts'

// Reproducible overhead baseline for the particle cloud. Node has no canvas
// Path2D, so provide a no-op stand-in; the measured cost is the speck math
// and bucket assignment, which is the dominant CPU work in paintCloud.
class StubPath2D {
  moveTo() {}
  arc() {}
}
;(globalThis as unknown as { Path2D: typeof StubPath2D }).Path2D = StubPath2D

const cloud = makeCloud()
const ctx = {
  globalAlpha: 0,
  fill() {
    /* no-op: bucket count is fixed at 8 */
  },
} as unknown as CanvasRenderingContext2D

const frames = Number(process.env.BENCH_FRAMES || 600)
const repeats = Number(process.env.BENCH_REPEATS || 3)

function benchOnce(): Record<string, number> {
  const times: number[] = []
  for (let f = 0; f < frames; f++) {
    const t = f / 30
    const start = performance.now()
    paintCloud(ctx, cloud, 310, 80, t, 0.25)
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const mean = times.reduce((a, b) => a + b, 0) / frames
  return {
    frames,
    meanUs: +(mean * 1000).toFixed(2),
    p95Us: +(times[Math.floor(frames * 0.95)] * 1000).toFixed(2),
    minUs: +(times[0] * 1000).toFixed(2),
    maxUs: +(times[frames - 1] * 1000).toFixed(2),
  }
}

const repeatRuns = Array.from({ length: repeats }, benchOnce)
const density = Math.min(1, Math.max(0.22, (310 / 310) ** 1.6))
const result = {
  specks: cloud.length,
  density,
  frames,
  repeats,
  repeatRuns,
  repeatMeanUs: +(repeatRuns.reduce((a, r) => a + r.meanUs, 0) / repeats).toFixed(2),
}

console.log(JSON.stringify(result))

// Optional archive merge: PARTICLE_PERF_ARCHIVE points at
// docs/benchmarks/particle-perf.json; this writes the nodeBench section without
// touching browserRuns already collected by the Playwright probe.
const archivePath = process.env.PARTICLE_PERF_ARCHIVE
if (archivePath) {
  const full = path.resolve(archivePath)
  let archive: Record<string, unknown>
  if (fs.existsSync(full)) {
    archive = JSON.parse(fs.readFileSync(full, 'utf8'))
  } else {
    archive = { measuredAt: new Date().toISOString(), browserRuns: [] }
  }
  const host = {
    cpu: os.cpus()[0]?.model,
    os: os.platform(),
    arch: process.arch,
    node: process.version,
  }
  archive.host = archive.host ?? host
  archive.methodology = archive.methodology ?? {
    browserProbe: 'tests/particle-perf.spec.ts',
    nodeBench: 'scripts/bench-particles.ts',
    earlyFrames: 120,
    drainFrames: 1080,
    lateFrames: 120,
    longtaskRule: 'gap >50ms overlapping a longtask interval => blocked; otherwise suspended',
    heap: 'HeapProfiler.collectGarbage twice before each post-GC sample; growth = late - early',
  }
  archive.nodeBench = {
    measuredAt: new Date().toISOString(),
    host,
    methodology: {
      script: 'scripts/bench-particles.ts',
      timing: 'elapsed around paintCloud only; StubPath2D no-op, no canvas fillPath',
      frames,
      repeats,
    },
    ...result,
  }
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, JSON.stringify(archive, null, 2))
}
