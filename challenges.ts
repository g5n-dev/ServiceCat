import type { Message } from './shared.ts'

export type Staff = { id: string; name: string; role: 'admin' | 'operator' | 'agent' }
export type TurnRef = { sessionId: string; messageId: string }
export type Verdict = 'pass' | 'fail' | 'unsure'
export const issueOptions = {
  intent: '意图错误',
  answer: '回复不当',
  action: '执行异常',
  other: '其他问题',
} as const
export type Issue = keyof typeof issueOptions
export type Judgment = { verdict: Verdict; issue?: Issue; note?: string }
export type Vote = Judgment & { by: string; at: number; activeMs?: number; origin?: 'manual' }
export type Dispatch = {
  deliveryIds?: string[]
  deliveryVersion?: number
  requestId: string
  title: string
  turns: TurnRef[]
  assignees: string[]
  copies: 1 | 2
}
export type Round = TurnRef & {
  id: string
  ordinal: number
  input: Message
  responses: Message[]
  intents: string[]
}
export type ReviewItem = Round & {
  earned?: number
  assigned: string[]
  submitted: string[]
  votes: Vote[]
  result?: Vote // automatic result or manual resolution
  disputed: boolean // needs manual arbitration
}
export type MissionSummary = {
  id: string
  title: string
  createdAt: number
  closed: boolean
  copies: 1 | 2
  total: number
  decided: number
  disputed: number
  failed: number
  mine: number
  done: number
  points: number
}
export type ChallengeHub = {
  staff: Staff[]
  missions: MissionSummary[]
}
export type Mission = MissionSummary & {
  // Managers see all items, reviewers see assigned only. No peers' votes or
  // outcome for an assigned reviewer before they submit.
  items: ReviewItem[]
}
export const dispatchLimit = 50

// Counts refer to review assignments, not unique turns. Waiting ballots are
// counted in workload only until all reviewers have answered.
export type ReviewerCounts = {
  assigned: number
  submitted: number
  pending: number
  cancelled: number
  sealed: number
  pass: number
  fail: number
  unsure: number
  solo: number
  paired: number
  agreed: number
  disputed: number
  adjudicated: number
  upheld: number
  timed: number
  activeMs: number
  lastAt?: number
  points: number
}
export type ReviewerRow = ReviewerCounts & { id: string }
export type ReviewerReport = {
  reviewers: ReviewerRow[]
  byMission?: ReviewerRow[]
  capacity?: ChallengeCapacity
}
export const reviewLimits = { missions: 1000, questions: 20000, bytes: 128 * 1024 * 1024 }
export type ChallengeCapacity = typeof reviewLimits
