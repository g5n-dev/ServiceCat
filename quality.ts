import type { Policy } from './routing.ts'
export const phraseDefaults = {
  waiting: '我正在为您核实，请稍等片刻。',
  greeting: '您好！请问有什么可以帮您？我可以帮您查询订单、跟踪物流或转接人工客服。',
  fallback: '还没有匹配到可办理的服务，请补充具体需求或输入「转人工」。',
  missing: '{reason}',
  blocked: '这项服务目前无法自动处理，可转接人工客服。',
  approval: '{service} · {reason}',
  handoff: '已转交人工客服。',
  failure: '服务暂时不可用，请稍后重试或转接人工客服。',
  stopped: '已停止处理。已提交的外部操作请以执行记录为准。',
  corrected: '已撤回尚未执行的请求。请告诉我正确的订单号和要办理的业务。',
}
export type Scene = keyof typeof phraseDefaults
export type Phrases = typeof phraseDefaults
export const phraseVariables: Record<Scene, string[]> = Object.fromEntries(
  Object.keys(phraseDefaults).map((k) => [
    k,
    [
      'agent',
      'customer',
      ...(['missing', 'approval'].includes(k) ? ['reason'] : []),
      ...(k === 'approval' ? ['service'] : []),
    ],
  ]),
) as Record<Scene, string[]>
export type PromptContent = { prompt: string; phrases: Phrases }
export type PromptRevision = PromptContent & { id: string; at: number; operator: string; note: string }
export type PromptProfile = {
  agentId: string
  revision: string
  live: PromptContent
  draft?: PromptRevision
  history: PromptRevision[]
}
export type PromptSample = {
  reply: string
  system: string
  model?: string
  durationMs?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  estimatedTokens?: import('./usage.ts').TokenField[]
}
export type PromptPreview = { live: PromptSample; candidate: PromptSample }
export type PolicyOutcome = {
  actual: string
  status: string
  passed: boolean
  confidence: number
  approval: boolean
  blocked: boolean
  calls: string[]
  reason?: string
  steps: string[]
}
export type ComparisonRow = {
  arm?: 'A' | 'B'
  sessionId?: string
  messageId?: string
  agentName?: string
  id: string
  source: 'evaluation' | 'badcase'
  agentId: string
  text: string
  expected: string
  live: PolicyOutcome
  candidate: PolicyOutcome
  change: 'improved' | 'regressed' | 'changed' | 'same'
}
export type PolicyStats = {
  passed: number
  blocked: number
  approval: number
  calls: number
  predictions: number
}
export type PolicyReport = {
  baselineRevision?: number
  workspaceVersion?: number
  scopeSamples?: number
  ab?: { percent: number; unitsA: number; unitsB: number; algorithm: 'group-v1' }
  name?: string
  parentId?: string
  source?: 'manual' | 'scheduled'
  sampleVersion?: string
  thresholds?: import('./qualityConfig.ts').Thresholds
  checks?: import('./qualityConfig.ts').MetricCheck[]
  excluded?: number
  id: string
  at: number
  operator: string
  baseline: Policy
  candidate: Policy
  total: number
  live: PolicyStats
  next: PolicyStats
  improved: number
  regressed: number
  changed: number
  appliedAt?: number
}
export type Comparison = PolicyReport & { rows: ComparisonRow[] }
