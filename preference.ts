import type { EvidenceReport, Sample } from './evidence.ts'
import type { ReplyCheck, Review } from './replyChecks.ts'
import { checkReply } from './replyChecks.ts'
export type Choice = 'a' | 'b' | 'tie' | 'neither'
export type PreferenceVote = {
  id: string
  a: string
  b: string
  choice: Choice
  author: string
  reason: string
  at: number
  mine: boolean
}
export type RewardModel = {
  id: string
  at: number
  author: string
  version: string
  weights: number[]
  train: number
  test: number
  accuracy: number
  baseline: number
  target: number
  minTrain: number
  minTest: number
  eligible: boolean
  fingerprint: string
  active: boolean
  activatedBy?: string
  activatedAt?: number
}
export type PreferenceBoard = {
  votes: PreferenceVote[]
  models: RewardModel[]
  fingerprint: string
  train: number
  test: number
  excluded: number
  total: number
  choices: Record<string, 'a' | 'b' | 'tie'>
}
const clean = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '')
export const question = (s: Sample) => s.data.userText || s.data.reference || s.data.transcript || ''
export function comparable(r: EvidenceReport) {
  const a = new Map(r.a.map((x) => [x.id, x])),
    b = new Map(r.b.map((x) => [x.id, x]))
  return r.matches.flatMap((m) => {
    const x = a.get(m.a),
      y = b.get(m.b)
    if (
      !x ||
      !y ||
      !x.data.reply?.trim() ||
      !y.data.reply?.trim() ||
      clean(x.data.reply) === clean(y.data.reply)
    )
      return []
    if (!clean(question(x)) || clean(question(x)) !== clean(question(y))) return []
    if (
      x.data.expectedIntent &&
      y.data.expectedIntent &&
      clean(x.data.expectedIntent) !== clean(y.data.expectedIntent)
    )
      return []
    return [{ x, y, group: clean(question(x)) }]
  })
}

// Only compare criteria that were evaluated for both replies. Missing or
// non-applicable grades never become an implicit win for either side.
export function difference(checks: ReplyCheck[], x: Sample, y: Sample, reviews: Map<string, Review>) {
  const grades = (s: Sample) => reviews.get(s.id)?.findings ?? checkReply(checks, s)
  const a = grades(x),
    b = grades(y)
  return checks.map((c, i) => {
    const left = a[i],
      right = b[i]
    if (
      (!c.enabled && c.enabled !== undefined) ||
      !left ||
      !right ||
      !['pass', 'fail'].includes(left.status) ||
      !['pass', 'fail'].includes(right.status)
    )
      return 0
    return Number(left.status === 'pass') - Number(right.status === 'pass')
  })
}
export type PairExample = { features: number[]; winner: 1 | -1 }
export const predict = (w: number[], x: number[]) => x.reduce((s, v, i) => s + v * w[i], 0)
export function fitPreference(rows: PairExample[]) {
  // Pairwise logistic reward model with L2 shrinkage and non-negative
  // coefficients. A learned weight can never reward a failed check.
  const weights = rows[0].features.map(() => 0)
  const gradient = weights.slice()
  for (let step = 0; step < 100; step++) {
    gradient.fill(0)
    for (const { features, winner } of rows) {
      const scale = winner / (1 + Math.exp(winner * predict(weights, features)))
      for (let i = 0; i < weights.length; i++) gradient[i] += scale * features[i]
    }
    for (let i = 0; i < weights.length; i++)
      weights[i] = Math.max(0, weights[i] + 0.35 * (gradient[i] / rows.length - 0.04 * weights[i]))
  }
  return weights
}
