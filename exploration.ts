import type { TokenCounts } from './models.ts'
export type ExplorationConfig = {
  enabled: boolean
  modelId: string
  dailyLimit: number
  revision: number
  used: number
}
export type ExplorationResult = {
  postAction?: boolean
  taskId: string
  at: number
  status: 'running' | 'ready' | 'failed' | 'expired'
  source: 'auto' | 'manual'
  model: string
  usage?: TokenCounts
  reason?: string
  checks: {
    kind: 'binding' | 'order' | 'external' | 'plan'
    status: 'pass' | 'blocked' | 'unknown'
    detail: string
  }[]
  findings?: { advice: 'review' | 'clarify' | 'decline'; rationale: string; steps: string[] }
}
export type ExplorationView = { result: ExplorationResult | null }
// Server-only, stored with the workspace and never included in state or patch responses.
export type ExplorationState = ExplorationConfig & {
  day: string
  binding: string
  results: { result: ExplorationResult; snapshot: string }[]
}
