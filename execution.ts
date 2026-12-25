export type Task = {
  knowledgeRank?: import('./knowledge.ts').RecallRank
  sandbox?: boolean
  id: string
  sessionId: string
  intentId: string
  capabilityId: string
  status: string
  createdAt: number
  updatedAt: number
  attempts: number
  input: Record<string, unknown>
  receipt?: {
    receiptId: string
    executedAt: number
    reportedAt: number
    withdrawalAt?: number
    source: 'entry' | 'admin'
    review?: 'accepted' | 'rejected'
    reviewer?: string
    reviewedAt?: number
    note?: string
  }
  result?: unknown
  error?: string
  [key: string]: unknown
}
export type EventRecord = {
  id: string
  type: string
  sessionId: string
  agentId?: string
  intentId?: string
  taskId?: string
  tenantId: string
  version: number
  traceId: string
  time: number
  data: Record<string, unknown>
}
export type Order = { id: string; status: string; address: string }
