import type { ComparisonRow, PolicyOutcome } from './quality.ts'

function classify(before: PolicyOutcome, after: PolicyOutcome): ComparisonRow['change'] {
  if (before.passed !== after.passed) return after.passed ? 'improved' : 'regressed'
  return JSON.stringify(before) === JSON.stringify(after) ? 'same' : 'changed'
}

// A renamed agent is still the same input. A revised expectation is a new
// evaluation target, even when it reuses the original case id.
export function pairSamples(previous: ComparisonRow[], current: ComparisonRow[]) {
  const key = (row: ComparisonRow) => row.source + '/' + row.id
  const unmatched = new Map(previous.map((row) => [key(row), row]))
  const rows: ComparisonRow[] = [],
    added: ComparisonRow[] = []
  const edited: { before: ComparisonRow; after: ComparisonRow }[] = []
  for (const after of current) {
    const before = unmatched.get(key(after))
    if (!before) {
      added.push(after)
      continue
    }
    unmatched.delete(key(after))
    if (
      before.text !== after.text ||
      before.expected !== after.expected ||
      before.agentId !== after.agentId
    ) {
      edited.push({ before, after })
      continue
    }
    rows.push({ ...after, live: before.candidate, change: classify(before.candidate, after.candidate) })
  }
  return { rows, added, removed: [...unmatched.values()], edited }
}
