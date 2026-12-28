export type IntentRule = {
  prefetch?: boolean
  parentId?: string
  id: string
  name: string
  type: string
  keywords: string[]
  capabilityId: string
  enabled: boolean
  priority: number
  risk: 'low' | 'medium' | 'high'
}
export type Policy = {
  minConfidence: number
  approval: 'write' | 'all'
  timeoutMs: number
  retries: number
  allowPredict: boolean
  allowInterrupt: boolean
  maxConcurrent: number
  agentId?: string
}
export type FeeContext = {
  service: '退款' | '退货' | '仅退款' | '退货退款' | '取消订单' | '修改收货地址'
  place?: string
  channel?: string
  product?: string
  audience?: string
}
export type TurnCall = {
  capabilityId: string
  phase: 'partial' | 'final' | 'binding' | 'direct'
  outcome: 'prepared' | 'reused' | 'discarded' | 'stale' | 'dispatched' | 'miss'
  revision: number
  sourceRevision?: number
  // Presence means the partial read prepared a draft reply. Only 'reused'
  // confirms that it was used after final input validation.
  replyCandidate?: true
  durationMs: number
  taskId?: string
}
export type TurnCallHistory = { calls: TurnCall[]; dropped: number }
export type Intent = {
  disambiguation?: { reason: 'choice' | 'collision' | 'slots' | 'competing'; candidates: string[] }
  wasMissing?: true
  briefOrder?: boolean
  preloads?: TurnCallHistory
  missingSlot?: 'orderId' | 'address'
  // A completed knowledge turn may supply a fee subject, never an
  // order or an authorization. A follow-up owns its own lookup and receipt.
  // Only a reference to the visible quotation, never an instruction
  // or an extra field in the connector's input.
  /** One fully numbered, independently confirmed clause of a compound turn. */
  feeDecision?: true
  feeQuote?: { messageId: string; replyId: string; taskId: string; revision: string }
  feeContext?: FeeContext
  feeFollowUp?: { messageId: string; query: string }
  /** Short input accepted by the planner, for matching a historical lookup to its original turn. */
  feeFollowUpText?: string
  orderAttemptAbsent?: true
  orderHistoryGap?: boolean
  orderAttempt?: {
    ordinal: number
    completeInput?: true
    aliasTerms?: string[]
    taskId: string
    operation: NonNullable<import('./execution.ts').Task['orderOperation']>
    capabilityId: string
    ruleId: string
    messageId: string
  }
  inquiryFor?: NonNullable<import('./execution.ts').Task['orderOperation']>
  /** Auditable expansion of a shared batch pronoun; never replaces customer text. */
  batchExpansion?: {
    groupId: string
    sourceMessageId?: string
    sourceText: string
    resolvedClause: string
    orderId: string
    operation: 'order.refund' | 'order.cancel'
  }
  inquiryIntentId?: string
  inquiryTaskId?: string
  inquiryRuleId?: string
  inquiryOrdinal?: number
  inquiryResult?: 'linked' | 'not_found' | 'unavailable' | 'address_mismatch' | 'missing_order'
  topic?: import('./topic.ts').TopicDecision
  ruleId?: string
  messageId?: string
  priority?: number
  rank?: number
  parentIntentId?: string
  resumesId?: string
  interruptedId?: string
  id: string
  type: string
  confidence: number
  revision: number
  status: string
  entities: Record<string, string>
  risk: 'low' | 'medium' | 'high'
  capabilityId?: string
  reason?: string
  createdAt: number
  [key: string]: unknown
}
export type EvaluationOrigin =
  | { kind: 'turn'; messageId: string; sessionId?: string }
  | { kind: 'evidence'; runId: string; revision: string; sampleId: string }
  | { kind: 'race'; reportId: string; outcomeId: string; modelId: string }
export type Evaluation = {
  origin?: EvaluationOrigin
  id: string
  text: string
  expected: string
  agentId: string
  blockedReason?: string
  actual?: string
  passed?: boolean
  at?: number
}

// Rule identifiers cannot contain an arrow. Keep the scalar representation
// used by older stored examples and make ordered expectations opt-in.
export const sequenceSeparator = ' → '
export const validSequence = (value: string) => {
  const list = value.split(sequenceSeparator)
  return list.length <= 8 && list.every((type) => /^[\w.:-]{1,128}$/.test(type))
}
export function routeResult(intents: Intent[], expected: string) {
  const actual = intents.map((i) => i.type).join(sequenceSeparator)
  const passed =
    !intents.some((i) => i.status === 'blocked') &&
    (expected.includes(sequenceSeparator) ? actual === expected : intents[0]?.type === expected)
  return { actual, passed }
}
