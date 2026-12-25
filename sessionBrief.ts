/** An immutable, staff-supplied scope for one conversation. Never a grant of permissions. */
export type SessionBrief = {
  note?: string
  orderId?: string
  intents?: string[]
  reviewAll?: boolean
  disablePrefetch?: boolean
  minConfidence?: number
}
export type CandidatePlan = {
  type: string
  status: string
  reason?: string
  confidence: number
  calls: { id: string; approval: boolean; waitMs: number }[]
  prefetch: boolean
  orderId?: string
  action: 'tool' | 'model' | 'reply' | 'handoff' | 'ask' | 'blocked' | 'unknown'
}
