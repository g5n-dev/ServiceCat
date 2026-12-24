import type { Channel } from './conversation.ts'

export const frequencyPageSize = 12
export const frequencyKinds = [
  'question',
  'tool',
  'intent',
  'prefetch',
  'model',
  'knowledge',
  'agent',
] as const
export const frequencyChannels = [
  'chat',
  'voice',
  'phone',
  'sim',
  'avatar',
  'webhook',
  'wechat',
] as const satisfies readonly Channel[]
export type FrequencyKind = (typeof frequencyKinds)[number]

export type FrequencyQuery = {
  dimension: FrequencyKind
  days?: 0 | 1 | 7 | 30
  source?: 'live' | 'demo' | 'sandbox'
  agentId?: string
  channel?: Channel
  unmatchedOnly?: boolean
  query?: string
  within?: { dimension: FrequencyKind; key: string }
  selected?: string
  page?: number
}

export type FrequencyRow = {
  key: string
  label: string
  count: number
  turns: number
  sessions: number
  unmatched: number
  // Attempts on related turns. For a tool row, only that tool is included.
  attempts: number
  tasks: number
  completed: number
  failed: number
  uncertain: number
  reused: number
  carried: number
  previous?: number
}
export type FrequencySample = {
  id: string
  at: number
  ordinal: number
  channel: Channel
  question?: string
  unmatched: boolean
  attempts: number
}
export type FrequencyReport = {
  at: number
  totals: { turns: number; sessions: number; attempts: number; unmatched: number; omitted: number }
  rows: FrequencyRow[]
  page: number
  pages: number
  groups: number
  selected?: FrequencyRow
  related: Record<FrequencyKind, FrequencyRow[]>
  samples: FrequencySample[]
}
