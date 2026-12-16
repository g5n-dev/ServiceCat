import type { TokenCounts, TokenField } from '../usage'

// An aggregate may contain estimates and also omit unreported older calls.
// The two markers are independent. A missing metric has neither.
export function formatCount(counts: TokenCounts | undefined, key: TokenField, partial = false) {
  const value = counts?.[key]
  if (value == null) return '—'
  return (
    (partial ? '≥ ' : '') + (counts?.estimated?.includes(key) ? '≈ ' : '') + value.toLocaleString('en-US')
  )
}

export function estimateNote(counts: TokenCounts) {
  return counts.total != null &&
    !counts.estimated?.includes('total') &&
    counts.estimated?.includes('input') &&
    counts.estimated.includes('output')
    ? '总量由模型上报，输入和输出按本地估算比例拆分。'
    : '≈ 表示本地估算。'
}
