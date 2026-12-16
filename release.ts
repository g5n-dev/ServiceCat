import type { Policy } from './routing.ts'
export type ReleaseConfig = {
  version: number
  enabled: boolean
  protectInterruptions?: boolean
  requireApproval: boolean
  minSamples: number
  minImproved: number
  maxAgeHours: number
  maxOpenCases: number | null
}
export const defaultReleaseConfig: ReleaseConfig = {
  version: 0,
  enabled: false,
  requireApproval: true,
  minSamples: 1,
  minImproved: 0,
  maxAgeHours: 24,
  maxOpenCases: null,
}
export type ReleaseStatus =
  'pending' | 'approved' | 'rejected' | 'cancelled' | 'published' | 'verified' | 'failed' | 'rolledBack'
export type ReleaseCheck = {
  key: 'fresh' | 'regression' | 'metrics' | 'samples' | 'scope' | 'improved' | 'age' | 'cases' | 'changed'
  actual: number
  limit: number
  passed: boolean
}
export type ReleaseRequest = {
  id: string
  reportId: string
  name: string
  configVersion: number
  approvalRequired?: boolean
  baseline: Policy
  candidate: Policy
  status: ReleaseStatus
  checks: ReleaseCheck[]
  createdAt: number
  createdBy: string
  creatorId: string
  note: string
  reviewedAt?: number
  reviewedBy?: string
  reviewNote?: string
  cancelledAt?: number
  cancelledBy?: string
  publishedRevision?: number
  publishedAt?: number
  publishedBy?: string
  backupId?: string
  verifiedAt?: number
  verifiedBy?: string
  verifiedMetricFailures?: number
  verifiedPassed?: number
  verifiedTotal?: number
  verifiedScopeSamples?: number
  rolledBackAt?: number
  rolledBackBy?: string
}
export type ReleaseState = { config: ReleaseConfig; requests: ReleaseRequest[] }
