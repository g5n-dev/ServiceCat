// Opt in per agent. Old snapshots never grant new tools or cross-session access.
export type Assistance = {
  readLimit: number
  memoryDays: number
  feedback: boolean
  strictFacts: boolean
}

export const noAssistance: Assistance = { readLimit: 0, memoryDays: 0, feedback: false, strictFacts: false }
export const maxReads = 6
export const maxMemoryDays = 30

export type TurnSafety = {
  injection?: 'override' | 'disclosure' | 'role' | 'bypass'
  masked?: number
  memory?: 'saved' | 'forgotten' | 'used'
  facts?: 'ok' | 'unsupported' | 'conflict' | 'action' | 'sensitive'
  learned?: number
  planner?: {
    rounds: number
    reads: number
    limit: number
    stop: 'running' | 'answered' | 'limit' | 'duplicate' | 'denied' | 'failed' | 'cancelled'
  }
}
export type AnswerPreference = {
  value: 'brief' | 'detail' | 'en' | 'zh' | 'forget'
  at: number
  until: number
}
