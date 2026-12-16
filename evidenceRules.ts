import type { Match, MetricResult } from './evidence.ts'
import type { ReplyCheck } from './replyChecks.ts'

export type Gate = {
  key: string
  name: string
  layer: string
  unit: string
  stat: 'value' | 'p95'
  scope: 'a' | 'b' | 'delta'
  op: 'gte' | 'lte'
  target: number
  minN: number
}
export type RuleVersion = {
  id: string
  seq: number
  parent?: string
  at: number
  author: string
  note: string
  gates: Gate[]
  checks?: ReplyCheck[]
}
type Status = 'pass' | 'fail' | 'unknown'
export type Verdict = {
  status: Status
  results: { status: Status; n: number; value?: number }[]
}
export type RuleRecord = {
  id: string
  version: string
  at: number
  author: string
  run: string
  other?: string
  revA: string
  revB?: string
  matchDigest?: string
  verdict: Verdict
  note: string
}
export type RuleHistory = { versions: RuleVersion[]; records: RuleRecord[] }

export const ruleLimits = { gates: 20, minN: 2000, note: 240, versions: 50, records: 100 } as const

// Detect stale selections even when manual links change independently of
// both batch revisions. This is a change token, never an authorization check.
export function matchDigest(matches: Match[]): string {
  const pairs = matches.map(({ a, b }) => a + ':' + b).sort()
  let h1 = 0x811c9dc5,
    h2 = 0x9e3779b9
  for (const pair of pairs) {
    for (let i = 0; i < pair.length; i++) {
      const c = pair.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 16777619)
      h2 = Math.imul(h2 ^ c, 0x85ebca6b)
    }
  }
  return [h1, h2].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}

export function judge(gates: Gate[], metrics: MetricResult[]): Verdict {
  const lookup = new Map(metrics.map((m) => [m.key, m]))
  const results = gates.map((gate): Verdict['results'][number] => {
    const m = lookup.get(gate.key)
    if (!m || m.layer !== gate.layer || m.unit !== gate.unit || (gate.stat === 'p95' && m.unit !== 'ms')) {
      return { status: 'unknown', n: 0 }
    }
    let n: number, value: number | undefined
    if (gate.scope === 'delta') {
      const left = m.pairedA[gate.stat],
        right = m.pairedB[gate.stat]
      n = m.pairedA.n === m.pairedB.n ? m.pairedA.n : 0
      if (left !== undefined && right !== undefined) value = right - left
    } else {
      const sample = m[gate.scope]
      n = sample.n
      value = sample[gate.stat]
    }
    if (!Number.isSafeInteger(n) || n < 1) return { status: 'unknown', n: 0 }
    if (value === undefined || !Number.isFinite(value)) return { status: 'unknown', n }
    if (!Number.isInteger(gate.minN) || gate.minN < 1 || n < gate.minN || !Number.isFinite(gate.target)) {
      return { status: 'unknown', n, value }
    }
    const passed = gate.op === 'gte' ? value >= gate.target : value <= gate.target
    return { status: passed ? 'pass' : 'fail', n, value }
  })
  const status = results.some((x) => x.status === 'fail')
    ? 'fail'
    : results.length && results.every((x) => x.status === 'pass')
      ? 'pass'
      : 'unknown'
  return { status, results }
}
