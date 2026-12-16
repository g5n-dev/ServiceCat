// node --experimental-transform-types scripts/bench-evidence-compact.ts
// CPU per decoded response after warmup. Excludes network, rendering, fixture
// generation and validation. "Cold" means a new report object, not a new VM.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpus, release } from 'node:os'
import { packQueue, unpackQueue } from '../evidenceCompact.ts'
import type { ConfirmedTags, TagCounts } from '../evidenceOntology.ts'
import { splitEvidenceTags } from '../evidenceTags.ts'

const perSide = 2000
const warmups = 6
const rounds = 32
const repetitions = 2
const clock =
  typeof process.threadCpuUsage === 'function' && process.platform !== 'win32' ? 'threadCpuUsage' : 'cpuUsage'

function hash(key: string | number) {
  return createHash('sha256')
    .update('fixed-queue-' + key)
    .digest('hex')
}
function uuid(key: string | number) {
  const s = hash(key)
  return [s.slice(0, 8), s.slice(8, 12), '4' + s.slice(13, 16), '9' + s.slice(17, 20), s.slice(20, 32)].join(
    '-',
  )
}

function fixture() {
  const labels = [
    '配送进度',
    '运费争议',
    '换货协商',
    '物流异常',
    '确认收货',
    '订单金额',
    '支付状态',
    '退款审核',
    '售后服务',
    '客户等级',
    '物流签收',
    'SLA等级',
  ]
  const samples = Array.from({ length: perSide * 2 }, (_, i) => ({
    id: uuid(i),
    data: {
      sampleId: 'Public-' + (i % perSide),
      ontologyTags: labels.map((label) => label + '-' + String(i).padStart(4, '0')).join('|'),
    },
  }))
  // Repeated external IDs and one deliberate cross-side UUID prefix collision.
  samples[perSide].id = samples[0].id.slice(0, 8) + samples[perSide].id.slice(8)
  assert.equal(new Set(samples.map((s) => s.id)).size, samples.length)
  assert.equal(new Set(samples.flatMap((s) => splitEvidenceTags(s.data.ontologyTags))).size, 48000)
  return {
    run: { revision: uuid('a') },
    other: { revision: uuid('b') },
    a: samples.slice(0, perSide),
    b: samples.slice(perSide),
  }
}

type Work = { run: () => ConfirmedTags; expected: ConfirmedTags; times: number[] }
function workload(report: ReturnType<typeof fixture>, full: boolean) {
  const nodes: ConfirmedTags['nodes'] = Array.from({ length: 16 }, (_, i) => ({
    id: hash('node' + i).slice(0, 32),
    name: '商品实体-' + i,
    type: 'product',
    source: 'manual',
    sampleIds: [],
  }))
  const queue: Record<string, TagCounts> = {}
  for (const [i, { id }] of report.a.concat(report.b).entries()) {
    if (full) {
      // Eight confirmed labels point to two distinct entities per sample.
      queue[id] = { unreviewed: 0, stale: 0, confirmed: 8, ignored: 4 }
      nodes[i % nodes.length].sampleIds.push(id)
      nodes[(i + 5) % nodes.length].sampleIds.push(id)
    } else if (i % 20 === 0) {
      queue[id] = { unreviewed: 9, stale: 1, confirmed: 1, ignored: 1 }
      nodes[(i / 20) % nodes.length].sampleIds.push(id)
    } else queue[id] = { unreviewed: 12, stale: 0, confirmed: 0, ignored: 0 }
  }
  const expected = { runRevision: report.run.revision, otherRevision: report.other.revision, nodes, queue }
  const packed = packQueue(expected, report.a, report.b)
  assert.equal(packed.size, full ? 4000 : 200)
  for (const side of [report.a, report.b]) assert.ok(Object.hasOwn(packed.counts, side[0].id))
  const original = JSON.stringify(expected)
  const compact = JSON.stringify(packed)
  const work = (run: Work['run']): Work => ({ run, expected, times: [] })
  return {
    decidedSamples: packed.size,
    entityRefs: nodes.reduce((total, node) => total + node.sampleIds.length, 0),
    jsonBytes: { original: Buffer.byteLength(original), compact: Buffer.byteLength(compact) },
    methods: {
      original: work(() => JSON.parse(original)),
      compactCold: work(() => unpackQueue(JSON.parse(compact), { ...report })),
      compactRefresh: work(() => unpackQueue(JSON.parse(compact), report)),
    },
  }
}

function measure(work: Work, warmup: boolean) {
  const n = warmup ? 1 : repetitions
  const results = new Array<ConfirmedTags>(n)
  const start = process[clock]()
  for (let i = 0; i < n; i++) results[i] = work.run()
  const { user, system } = process[clock](start)
  if (!warmup) work.times.push((user + system) / (1000 * n))
  for (const output of results) assert.deepEqual(output, work.expected)
}

function summarize({ methods, ...data }: ReturnType<typeof workload>) {
  const medianCpuMs = Object.fromEntries(
    Object.entries(methods).map(([name, { times }]) => {
      assert.equal(times.length, rounds)
      times.sort((a, b) => a - b)
      const median = (times[(rounds - 1) >> 1] + times[rounds >> 1]) / 2
      return [name, Number(median.toFixed(3))]
    }),
  )
  return { ...data, medianCpuMs }
}

const report = fixture()
const sparse = workload(report, false),
  full = workload(report, true)
// Rotate the starting method, reversing each cycle. Alternate decisions on
// the very same report so a cache of previous answers would fail validation.
const tasks = [...Object.values(sparse.methods), ...Object.values(full.methods)]
for (let round = 0; round < warmups + rounds; round++) {
  const reverse = Math.floor(round / tasks.length) % 2 === 1
  for (let i = 0; i < tasks.length; i++) {
    const slot = (round + (reverse ? tasks.length - i : i)) % tasks.length
    measure(tasks[slot], round < warmups)
  }
}
console.log(
  JSON.stringify({
    environment: {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpus()[0]?.model,
    },
    clock,
    perSide,
    tagsPerSample: 12,
    warmups,
    rounds,
    repetitions,
    sparse: summarize(sparse),
    full: summarize(full),
  }),
)
