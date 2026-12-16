import type { Policy } from './routing.ts'
export type Thresholds = {
  minPassRate: number | null
  maxRegressions: number | null
  maxBlockedRate: number | null
  maxApprovalRate: number | null
  maxCallsPerCase: number | null
  minSamples: number | null
}
export type MetricCheck = {
  key: keyof Thresholds
  limit: number
  actual: number | null
  passed: boolean
}
export type InspectionRule = 'unmatched' | 'blocked' | 'failure' | 'slow' | 'lowConfidence' | 'interrupted'
export type AutomationConfig = {
  enabled: boolean
  intervalMinutes: number
  inspect: boolean
  sampleRate: number
  lookbackHours: number
  rules: InspectionRule[]
  latencyMs: number
  confidence: number
  autoCollect: boolean
  retest: boolean
  reportId?: string
  thresholds: Thresholds
}
export type InspectionHit = {
  sessionId: string
  messageId: string
  text: string
  reasons: InspectionRule[]
  caseId?: string
}
export type InspectionPreview = {
  eligible: number
  sampled: number
  matched: number
  hits: InspectionHit[]
}
export type AutomationRun = InspectionPreview & {
  config?: AutomationConfig
  id: string
  at: number
  operator: string
  source: 'manual' | 'scheduled'
  collected: number
  reportId?: string
  error?: string
}
export type AutomationState = {
  config: AutomationConfig
  revision: number
  updatedBy?: string
  nextAt?: number
  candidate?: Policy
  name?: string
  runs: AutomationRun[]
}
export const defaultThresholds: Thresholds = {
  minPassRate: 100,
  maxRegressions: 0,
  maxBlockedRate: null,
  maxApprovalRate: null,
  maxCallsPerCase: null,
  minSamples: 1,
}
export const defaultAutomation: AutomationConfig = {
  enabled: false,
  intervalMinutes: 20,
  inspect: true,
  sampleRate: 100,
  lookbackHours: 24,
  rules: ['unmatched', 'failure', 'slow'],
  latencyMs: 3000,
  confidence: 65,
  autoCollect: false,
  retest: false,
  thresholds: defaultThresholds,
}
