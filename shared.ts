import type { ModelConfig } from './models.ts'
import type { Evaluation, IntentRule, Policy } from './routing.ts'
import type { EventRecord, Order, Task } from './execution.ts'
import type { Session } from './conversation.ts'
export type { Intent, Evaluation, IntentRule, Policy } from './routing.ts'
export type { EventRecord, Task } from './execution.ts'
export type { Attachment, Channel, Message, Session, TurnCaseInfo, TurnReview } from './conversation.ts'

export type Page =
  | 'quality'
  | 'overview'
  | 'sessions'
  | 'agents'
  | 'planners'
  | 'models'
  | 'intents'
  | 'flow'
  | 'capabilities'
  | 'policies'
  | 'executions'
  | 'simulator'
  | 'voice'
  | 'insights'
  | 'evaluations'
  | 'trace'
  | 'deployment'
  | 'billing'
  | 'settings'
  | 'cards'
  | 'tenants'
  | 'knowledge'
export type Agent = {
  assistance?: import('./agentPolicy.ts').Assistance
  id: string
  name: string
  topic?: import('./topic.ts').TopicConfig
  clarification?: import('./clarification.ts').Clarification
  description: string
  phrases?: import('./quality.ts').Phrases
  prompt: string
  knowledge: string
  modelId: string
  /** Opt-in chat candidates alongside modelId. The grace period starts at first usable output. */
  modelRoute?: { alternatives: string[]; preferMs: number }
  /** Opt-in, voice only. A classifier can choose a fixed bridge, never an answer or a tool. */
  voiceOrchestration?: import('./voiceOrchestration.ts').VoiceOrchestration
  capabilityIds: string[]
  enabled: boolean
  flowId?: string
  avatar?: string
}
export type Connection = {
  id: string
  name: string
  kind: 'http' | 'mcp' | 'a2a'
  url: string
  enabled: boolean
  auth: 'none' | 'bearer' | 'basic' | 'header'
  username?: string
  header?: string
  secret?: string
  hasSecret?: boolean
}
export type Capability = {
  connectionId?: string
  id: string
  name: string
  description: string
  kind: 'builtin' | 'http' | 'mcp' | 'a2a' | 'sql'
  source?: string
  query?: string
  replyPath?: string
  a2aVersion?: '1.0' | '0.3'
  url?: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  tool?: string
  secret?: string
  hasSecret?: boolean
  enabled: boolean
  risk: 'low' | 'medium' | 'high'
  timeoutMs: number
  schema?: string
  body?: string
  idempotent?: boolean
}
export type FlowNode = {
  id: string
  type: 'trigger' | 'condition' | 'capability' | 'reply' | 'approval' | 'model' | 'wait' | 'handoff'
  x: number
  y: number
  label: string
  value: string
}
export type Flow = {
  id: string
  name: string
  nodes: FlowNode[]
  edges: { id: string; source: string; target: string; branch?: 'yes' | 'no' }[]
  enabled: boolean
}
export type Version = {
  interruption?: import('./speech.ts').Interruption
  id: string
  createdAt: number
  note: string
  policy: Policy
  flows: Flow[]
  rules: IntentRule[]
  agents: Agent[]
}
export type { Interruption } from './speech.ts'
export type State = {
  planners?: import('./planning.ts').PlanningAgent[]
  exploration?: import('./exploration.ts').ExplorationState
  workspaceHistory?: import('./workspaceVersions.ts').WorkspaceVersion[]
  policyRevision?: number
  release?: import('./release.ts').ReleaseState
  strategyGuide?: import('./strategyGuide.ts').StrategyGuide
  intentDiscovery?: import('./intentDiscovery.ts').DiscoveryState
  qualityAutomation?: import('./qualityConfig.ts').AutomationState
  badCases?: import('./badcases.ts').BadCase[]
  promptProfiles?: import('./quality.ts').PromptProfile[]
  policyReports?: import('./quality.ts').PolicyReport[]
  modelUsage?: import('./usage.ts').ModelUsage[]
  cards: import('./cards.ts').CardTemplate[]
  interruption: import('./speech.ts').Interruption
  sessions: Session[]
  tasks: Task[]
  models: ModelConfig[]
  matrixBindings?: import('./models.ts').MatrixBinding[]
  events: EventRecord[]
  agents: Agent[]
  rules: IntentRule[]
  capabilities: Capability[]
  connections?: Connection[]
  policy: Policy
  flows: Flow[]
  versions: Version[]
  settings: import('./usage.ts').TokenPrices & {
    workspace: string
    operator: string
    budget: number
    retentionDays: number
  }
  // Read-only fingerprint of the formal suite for staff snapshots and patches.
  evaluationVersion?: string
  evaluations: Evaluation[]
  orders?: Order[]
}
