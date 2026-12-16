import { sequenceSeparator, validSequence } from './routing.ts'

export type CorrectionKind = 'missing' | 'replace' | 'extra' | 'order' | 'mixed'
type Correction = { kind: CorrectionKind; target?: string }

// Only a single absent intent is positive evidence for adding expressions.
// Order and multiplicity matter, so a set difference alone is insufficient.
function subsequence(short: string[], long: string[]) {
  let index = 0
  for (const type of long) if (type === short[index]) index++
  return index === short.length
}
export function correctionFor(expected: string, actual: string[]): Correction | undefined {
  if (!validSequence(expected)) return
  const wanted = expected.split(sequenceSeparator)
  // routeResult treats a scalar annotation as a check of the primary intent.
  if (wanted.length === 1) {
    const target = wanted[0]
    if (target === actual[0]) return
    if (actual.includes(target)) return { kind: 'order' }
    return { kind: !actual.length || actual[0] === 'unknown' ? 'missing' : 'replace', target }
  }
  if (wanted.length !== actual.length) {
    if (subsequence(wanted, actual)) return { kind: 'extra' }
    if (subsequence(actual, wanted)) {
      const target = wanted.find((type) => !actual.includes(type))
      return wanted.length === actual.length + 1 && target ? { kind: 'missing', target } : { kind: 'missing' }
    }
    return { kind: 'mixed' }
  }
  const mismatches = wanted.filter((type, i) => type !== actual[i])
  if (!mismatches.length) return
  if (mismatches.length === 1 && !actual.includes(mismatches[0])) {
    const target = mismatches[0]
    return { kind: actual[wanted.indexOf(target)] === 'unknown' ? 'missing' : 'replace', target }
  }
  const observed = [...actual].sort()
  return { kind: [...wanted].sort().every((v, i) => v === observed[i]) ? 'order' : 'mixed' }
}

export type DiscoveryConfig = {
  enabled: boolean
  intervalMinutes: number
  lookbackDays: number
  minCount: number
  minSessions: number
  lowConfidence: number
  includeLowConfidence: boolean
}

export const defaultDiscovery: DiscoveryConfig = {
  enabled: true,
  intervalMinutes: 20,
  lookbackDays: 7,
  minCount: 3,
  minSessions: 2,
  lowConfidence: 65,
  includeLowConfidence: true,
}

export type DiscoverySample = {
  sessionId: string
  messageId: string
  reason: 'unmatched' | 'corrected' | 'lowConfidence'
}
export type DiscoveryGroup = {
  evidence?: string
  corrections?: Partial<Record<CorrectionKind, number>>
  id: string
  agentId: string
  title: string
  keywords: string[]
  count: number
  sessions: number
  lastAt: number
  unmatched: number
  corrected: number
  lowConfidence: number
  samples: DiscoverySample[]
  ruleId?: string
}
export type DiscoveryReport = {
  scanned: number
  candidates: number
  qualified: number
  truncated: boolean
  groups: DiscoveryGroup[]
}
export type DiscoveryReview = {
  id: string
  at: number
  by: string
  status: 'ignored' | 'assigned'
  ruleId?: string
}
export type DiscoveryRun = DiscoveryReport & {
  at: number
  source: 'manual' | 'scheduled'
  config: DiscoveryConfig
}
export type DiscoveryAsset = {
  corrections?: Partial<Record<CorrectionKind, number>>
  revision: number
  id: string
  at: number
  by: string
  agentId: string
  title: string
  count: number
  sessions: number
  samples: DiscoverySample[]
  keywords: string[]
  rule: import('./routing.ts').IntentRule
  retiredAt?: number
}
export type DiscoveryState = {
  revision: number
  config: DiscoveryConfig
  nextAt?: number
  last?: DiscoveryRun
  reviews: DiscoveryReview[]
  assets?: DiscoveryAsset[]
}
