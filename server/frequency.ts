import { z } from 'zod'
import { questionPattern } from './questionPattern.ts'
import {
  frequencyChannels,
  frequencyPageSize as perPage,
  frequencyKinds,
  type FrequencyKind,
  type FrequencyReport,
  type FrequencyRow,
  type FrequencySample,
} from '../frequency.ts'
import { frequencyFacts, type Corpus, type TurnFacts } from './frequencyFacts.ts'
import type { Task } from '../shared.ts'

export const frequencyQuery = z.strictObject({
  dimension: z.enum(frequencyKinds),
  days: z.literal([0, 1, 7, 30]).default(7),
  source: z.enum(['live', 'demo', 'sandbox']).default('live'),
  channel: z.enum(frequencyChannels).optional(),
  agentId: z.string().trim().min(1).max(128).optional(),
  unmatchedOnly: z.boolean().optional(),
  query: z.string().trim().max(96).optional(),
  within: z.strictObject({ dimension: z.enum(frequencyKinds), key: z.string().min(1).max(512) }).optional(),
  selected: z.string().min(1).max(512).optional(),
  page: z.int().min(0).max(1000000).default(0),
})
const maxSamples = 6
const perRelation = 5
type Bucket = { row: FrequencyRow; sessionId?: string; inputId?: string }
type Groups = Map<string, Bucket>
const compare = (a: FrequencyRow, b: FrequencyRow) =>
  b.count - a.count ||
  b.sessions - a.sessions ||
  b.turns - a.turns ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
function bucket(key: string, label: string): Bucket {
  return {
    row: {
      key,
      label,
      count: 0,
      turns: 0,
      sessions: 0,
      unmatched: 0,
      attempts: 0,
      tasks: 0,
      completed: 0,
      failed: 0,
      uncertain: 0,
      reused: 0,
      carried: 0,
    },
  }
}

// Turns arrive contiguously by session, so distinct counts need two IDs
// per group rather than a Set of all matching conversations and messages.
function tally(groups: Groups, turn: TurnFacts) {
  return (key: string, label: string, count = 1, job?: Task, reused = false, carried = false) => {
    let b = groups.get(key)
    if (!b) {
      b = bucket(key, label)
      groups.set(key, b)
    }
    const row = b.row
    row.count += count
    if (reused) row.reused++
    if (carried) row.carried++
    if (job) {
      row.attempts += count
      row.tasks++
      if (job.status === 'completed') row.completed++
      else if (job.status === 'failed') row.failed++
      else if (job.status === 'uncertain') row.uncertain++
    }
    if (b.sessionId !== turn.session.id) {
      b.sessionId = turn.session.id
      b.inputId = undefined
      row.sessions++
    }
    if (b.inputId !== turn.input.id) {
      b.inputId = turn.input.id
      row.turns++
      if (!job) row.attempts += turn.attempts
      if (turn.unmatched) row.unmatched++
    }
  }
}
function top(groups: Groups) {
  const rows: FrequencyRow[] = []
  for (const { row } of groups.values()) {
    if (rows.length === perRelation && compare(row, rows.at(-1)!) >= 0) continue
    rows.push(row)
    rows.sort(compare)
    if (rows.length > perRelation) rows.pop()
  }
  return rows
}

export function frequencyReport(
  state: Corpus,
  query: z.output<typeof frequencyQuery>,
  at = Date.now(),
): FrequencyReport {
  const { days, dimension } = query
  const window = days * 86400000
  const start = days ? at - window : 0
  const { scan, hits } = frequencyFacts(state, query, start - window, at)
  const groups: Groups = new Map()
  const prior = new Map<string, number>()
  const totals = { turns: 0, sessions: 0, attempts: 0, unmatched: 0, omitted: 0 }
  let last: string | undefined
  scan((turn) => {
    if (turn.input.createdAt < start) {
      hits(turn, dimension, (key, _, n = 1) => prior.set(key, (prior.get(key) ?? 0) + n))
      return
    }
    if (last !== turn.session.id) {
      last = turn.session.id
      totals.sessions++
    }
    totals.turns++
    if (turn.unmatched) totals.unmatched++
    totals.attempts += turn.attempts
    totals.omitted += turn.input.caseInfo?.dispatch?.dropped ?? 0
    hits(turn, dimension, tally(groups, turn))
  })
  const term = query.query?.normalize('NFKC').toLowerCase()
  const alias =
    term && dimension === 'question' ? (term === '开票' ? '开发票' : questionPattern(term)) : undefined
  const ranked: FrequencyRow[] = []
  for (const { row } of groups.values()) {
    if (
      term &&
      !row.label.toLowerCase().includes(term) &&
      !row.key.toLowerCase().includes(term) &&
      !(alias && row.key.includes(alias))
    )
      continue
    if (days) row.previous = prior.get(row.key) ?? 0
    ranked.push(row)
  }
  ranked.sort(compare)
  const index = query.selected ? ranked.findIndex((r) => r.key === query.selected) : -1
  const pages = Math.ceil(ranked.length / perPage)
  const page = index >= 0 ? Math.floor(index / perPage) : Math.max(0, Math.min(query.page, pages - 1))
  const rows = ranked.slice(page * perPage, (page + 1) * perPage)
  const selected = index >= 0 ? ranked[index] : rows[0]
  const links = new Map<FrequencyKind, Groups>(frequencyKinds.map((k) => [k, new Map()]))
  const samples: FrequencySample[] = []
  // The second pass only expands edges of the selected group. Never
  // materialize a global question × tool × intent table or its payloads.
  if (selected)
    scan((turn) => {
      const { input, session } = turn
      if (input.createdAt < start) return
      let match = false
      hits(turn, dimension, (key) => {
        if (key === selected.key) match = true
      })
      if (!match) return
      let question = dimension === 'question' ? selected.label : undefined
      for (const [kind, group] of links) {
        if (kind === dimension) continue
        const add = tally(group, turn)
        if (kind === 'question')
          hits(turn, kind, (key, label) => {
            question = label
            add(key, label)
          })
        else hits(turn, kind, add)
      }
      if (samples.length === maxSamples && input.createdAt < samples.at(-1)!.at) return
      samples.push({
        id: input.id,
        at: input.createdAt,
        channel: session.channel,
        ordinal: turn.ordinal,
        unmatched: turn.unmatched,
        attempts: turn.attempts,
        question,
      })
      samples.sort((a, b) => b.at - a.at || b.ordinal - a.ordinal || a.id.localeCompare(b.id))
      if (samples.length > maxSamples) samples.pop()
    })
  const related = Object.fromEntries(
    [...links].map(([kind, group]) => [kind, top(group)]),
  ) as FrequencyReport['related']
  return { at, totals, rows, selected, page, pages, groups: ranked.length, related, samples }
}
