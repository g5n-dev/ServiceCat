// node scripts/bench-evidence-tags.ts
import assert from 'node:assert/strict'
import { cpus, release } from 'node:os'
import { countEvidenceTags, splitEvidenceTags, visitEvidenceTags } from '../evidenceTags.ts'

const rows = 4000
const warmups = 3
const rounds = 8
const methods = ['count', 'splitCount', 'visit', 'splitVisit'] as const
type Method = (typeof methods)[number]
const common =
  '配送进度|sla 等级|地址|发票服务|运费争议|vip|退款审核|商品规格|订单|api|payment|售后服务'.split('|')
const cases = {
  common,
  acronyms: common.map((s) => (s === 'payment' ? s : s.toUpperCase())),
  oneEmoji: common.with(1, '📦 等级'),
  multilingual:
    '配送進捗|주문|الطلب|发票服务|Échange|İade|Rückgabe|Σέρβις|ส่งของ|Доставка|payment|भुगतान'.split('|'),
  aliases: 'VIP|sla|运费争议|售后 VIP|API|物流异常|vip|送达|API|SLA|售后 vip|退款审核'.split('|'),
  unicodeAliases: 'ＶＩＰ|vip|e\u0301|É|İ|i\u0307|ﬃ|FFI|神|神|🧾|送货'.split('|'),
}

function workload(name: string, tags: string[]) {
  assert.equal(tags.length, 12)
  // Rotate the first spelling and vary the row suffix, keeping aliases
  // within a row identical apart from normalization or letter case.
  const values = Array.from({ length: rows }, (_, i) =>
    tags.map((_, j) => tags[(i + j) % tags.length] + '-' + i).join('|'),
  )
  const reference = values.map(splitEvidenceTags)
  const counts = reference.map((r) => r.length)
  const labels = reference.flat()
  const keys = labels.map((tag) => tag.toLowerCase())
  const times: Record<Method, number[]> = { count: [], splitCount: [], visit: [], splitVisit: [] }

  function measure(method: Method, warm: boolean) {
    const lengths = new Array<number>(rows)
    const visiting = method === 'visit' || method === 'splitVisit'
    const seenKeys = new Array<string>(visiting ? keys.length : 0)
    const seenLabels = new Array<string>(seenKeys.length)
    let n = 0
    function emit(key: string, label: string) {
      seenKeys[n] = key
      seenLabels[n++] = label
    }
    const start = process.threadCpuUsage()
    switch (method) {
      case 'count':
        for (let i = 0; i < rows; i++) lengths[i] = countEvidenceTags(values[i])
        break
      case 'splitCount':
        for (let i = 0; i < rows; i++) lengths[i] = splitEvidenceTags(values[i]).length
        break
      case 'visit':
        for (let i = 0; i < rows; i++) lengths[i] = visitEvidenceTags(values[i], emit)
        break
      case 'splitVisit':
        for (let i = 0; i < rows; i++) {
          const result = splitEvidenceTags(values[i])
          lengths[i] = result.length
          for (const tag of result) emit(tag.toLowerCase(), tag)
        }
    }
    const { user, system } = process.threadCpuUsage(start)
    assert.deepEqual(lengths, counts)
    if (visiting) {
      assert.equal(n, labels.length)
      assert.deepEqual(seenKeys, keys)
      assert.deepEqual(seenLabels, labels)
    }
    if (!warm) times[method].push((user + system) / 1000)
  }
  function summary() {
    const medianCpuMs = Object.fromEntries(
      methods.map((method) => {
        const t = times[method].sort((a, b) => a - b)
        assert.equal(t.length, rounds)
        return [method, Number(((t[(rounds - 1) >> 1] + t[rounds >> 1]) / 2).toFixed(3))]
      }),
    )
    return { name, emitted: labels.length, medianCpuMs }
  }
  return { measure, summary }
}

assert.ok(
  typeof process.threadCpuUsage === 'function' && process.platform !== 'win32',
  'Requires Node threadCpuUsage',
)
const jobs = Object.entries(cases).map(([name, tags]) => workload(name, tags))
// Alternate workloads and rotate which method runs first for each one.
for (let r = 0; r < warmups + rounds; r++) {
  for (let j = 0; j < jobs.length; j++) {
    const position = (j + r) % jobs.length
    for (let k = 0; k < methods.length; k++)
      jobs[position].measure(methods[(k + r + position) % methods.length], r < warmups)
  }
}
console.log(
  JSON.stringify({
    environment: {
      node: process.version,
      v8: process.versions.v8,
      icu: process.versions.icu,
      os: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpus()[0]?.model,
    },
    rows,
    tagsPerInput: 12,
    warmups,
    rounds,
    clock:
      'threadCpuUsage, user + system for one batch. Visit includes the same key/label sink in both methods. Fixture and output checks excluded.',
    results: jobs.map((job) => job.summary()),
  }),
)
