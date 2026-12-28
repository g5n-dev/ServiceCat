import type { Evaluation, Intent } from './routing.ts'

// Absence means a normal request. Even an empty tool map isolates the run.
export type ToolMock =
  { kind: 'success'; result: unknown } | { kind: 'failure'; error: string } | { kind: 'timeout' }

export type Sandbox = { tools: Record<string, ToolMock>; model?: string }
export type SandboxEvaluation = Evaluation & {
  contextCount?: number
  contextError?: string
  steps: {
    capabilityId: string
    status: 'simulated' | 'skipped' | 'failed'
    result?: unknown
    error?: string
  }[]
}
export const maxSandboxBytes = 65536

// Only projected rehearsal results cross the wire. No task IDs, raw inputs,
// credentials, stored approvals or connector response bodies.
export type BranchTurn = {
  text: string
  reply: string
  intents: {
    type: string
    status: string
    inquiryFor?: Intent['inquiryFor']
    inquiryResult?: Intent['inquiryResult']
    orderId?: string
    ruleId?: string
    shipping_status?: string
    order_time?: string
  }[]
  jobs: { capabilityId: string; status: string }[]
  resumedFrom?: number
  clarification?: boolean
  handoff?: boolean
}
export type BranchReport = { contextCount: number; original: BranchTurn; branch: BranchTurn[] }
export const maxBranchInputs = 8
export const maxBranchHistory = 40
