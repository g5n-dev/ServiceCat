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
export type Evaluation = {
  id: string
  text: string
  expected: string
  agentId: string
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
