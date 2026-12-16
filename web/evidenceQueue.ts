import type { EvidenceReport, Sample } from '../evidence.ts'
import {
  effectiveTag,
  hasConfirmedEntity,
  reviewState,
  type TagCounts,
  type TagGroup,
  type TagState,
} from '../evidenceOntology.ts'

export type TagFilter = 'all' | 'pending' | TagState
export type Scope = 'both' | 'a' | 'b'
export type QueueSelection = { filter: TagFilter; entity: string }
type Row = { a?: { sample: Sample }; b?: { sample: Sample } }
type Index = {
  bySample?: ReadonlyMap<string, { id: string }[]>
  queue?: Record<string, TagCounts>
}
export const stateLabels: Record<TagFilter, string> = {
  all: '全部标签状态',
  pending: '待处理',
  stale: '需重新复核',
  unreviewed: '尚未处置',
  ignored: '已忽略',
  confirmed: '已确认',
}

export function outstanding(counts: TagCounts, filter: TagFilter) {
  if (filter === 'ignored' || filter === 'confirmed') return 0
  if (filter === 'stale' || filter === 'unreviewed') return counts[filter]
  return counts.stale + counts.unreviewed
}

// A confirmed entity and requested tag status must occur on the same
// sample. Search and the evaluation verdict continue to match the pair.
export function reviewFilter(index: Index, scope: Scope, { filter, entity }: QueueSelection) {
  function eligible(row: Row, side: 'a' | 'b') {
    const sample = row[side]?.sample
    if (!sample || (scope !== 'both' && scope !== side)) return
    if (entity && !index.bySample?.get(sample.id)?.some((n) => n.id === entity)) return
    if (filter === 'all') return sample
    const counts = index.queue?.[sample.id]
    if (counts && (filter === 'pending' ? outstanding(counts, filter) : counts[filter])) return sample
  }
  return {
    matches: (row: Row) => !!(eligible(row, 'a') || eligible(row, 'b')),
    summary(row: Row) {
      const values = []
      const state = filter === 'all' ? 'pending' : filter
      for (const side of ['a', 'b'] as const) {
        const sample = eligible(row, side)
        const counts = sample && index.queue?.[sample.id]
        if (!counts) continue
        const count = state === 'pending' ? outstanding(counts, state) : counts[state]
        if (count) values.push(side.toUpperCase() + ' ' + count)
      }
      return values.length ? { label: stateLabels[state], sides: values.join(' / ') } : undefined
    },
    plan(rows: Row[], report: Pick<EvidenceReport, 'run' | 'other'>) {
      const entries = []
      let total = 0
      if (index.queue) {
        for (const row of rows) {
          for (const side of ['a', 'b'] as const) {
            const sample = eligible(row, side)
            const counts = sample && index.queue[sample.id]
            const run = side === 'a' ? report.run : report.other
            if (!sample || !counts || !run) continue
            const pending = outstanding(counts, filter)
            if (!pending) continue
            total += pending
            entries.push({ sample, run, side: side === 'a' ? ('A' as const) : ('B' as const) })
          }
        }
      }
      return { entries, total }
    },
  }
}

// Re-check the fresh sample response before presenting a decision. A second
// reviewer can settle a tag or remove a mapping after a queue was opened.
export function pendingGroups(groups: TagGroup[], id: string, { filter, entity }: QueueSelection) {
  if (entity && !hasConfirmedEntity(groups, id, entity)) return []
  return groups.filter((g) => {
    const status = reviewState(effectiveTag(g, id).status)
    return (
      (status === 'stale' || status === 'unreviewed') &&
      (filter === 'pending' || filter === 'all' || status === filter)
    )
  })
}
