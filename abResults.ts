import type { ComparisonRow } from './quality.ts'

export type Arm = 'A' | 'B'
export const assignedOutcome = (row: ComparisonRow) =>
  row.arm === 'A' ? row.live : row.arm === 'B' ? row.candidate : undefined

export function armResults(rows: ComparisonRow[]) {
  const empty = () => ({ count: 0, passed: 0, approval: 0, blocked: 0, calls: 0 })
  const groups = { A: empty(), B: empty() }
  for (const row of rows) {
    const result = assignedOutcome(row)
    if (!result || !row.arm) continue
    const group = groups[row.arm]
    group.count++
    group.passed += Number(result.passed)
    group.approval += Number(result.approval)
    group.blocked += Number(result.blocked)
    group.calls += result.calls.length
  }
  function metric(key: keyof typeof groups.A, label: string) {
    const rate = key !== 'count' && key !== 'calls'
    const value = (group: typeof groups.A) =>
      key === 'count' ? group.count : group.count ? (group[key] * (rate ? 100 : 1)) / group.count : null
    const a = value(groups.A),
      b = value(groups.B)
    return { key, label, rate, a, b, delta: a === null || b === null ? null : b - a }
  }
  return [
    metric('count', '样本数'),
    metric('passed', '通过率'),
    metric('blocked', '拦截率'),
    metric('approval', '审批率'),
    metric('calls', '平均计划调用数'),
  ]
}
