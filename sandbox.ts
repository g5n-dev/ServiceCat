import type { Evaluation } from './routing.ts'

// Absence means a normal request. Even an empty tool map isolates the run.
export type ToolMock =
  { kind: 'success'; result: unknown } | { kind: 'failure'; error: string } | { kind: 'timeout' }

export type Sandbox = { tools: Record<string, ToolMock>; model?: string }
export type SandboxEvaluation = Evaluation & {
  steps: {
    capabilityId: string
    status: 'simulated' | 'skipped' | 'failed'
    result?: unknown
    error?: string
  }[]
}
export const maxSandboxBytes = 65536
