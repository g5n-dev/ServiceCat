export type { TurnCall } from './routing.ts'
import type { Intent, TurnCall } from './routing.ts'
import type { Order } from './execution.ts'

export type Channel = 'sim' | 'chat' | 'voice' | 'phone' | 'avatar' | 'webhook' | 'wechat'
export type Attachment = { name: string; mime: string; url: string }
// Compact staff-only references on the original input survive trace rotation.
// No prompt text, generated content, endpoint, credentials or error payload.
export type VoiceWindow = { target: number; characters: number; reason: 'target' | 'limit' | 'drain' }
export type ModelDecision = {
  preferMs: number
  durationMs: number
  reason: 'first' | 'primary' | 'timeout' | 'fallback' | 'failed' | 'cancelled'
  candidates: {
    id: string
    name: string
    provider: string
    status: 'selected' | 'failed' | 'cancelled' | 'discarded'
    durationMs: number
    readyMs?: number
  }[]
}
export type SpeechAssessment = {
  confidence?: number
  minSegmentConfidence?: number
  incompleteAlternatives?: boolean
  threshold: number
  alternatives: number
  decision: 'accepted' | 'equivalent' | 'low' | 'conflict'
}
export type InterruptCause =
  | 'asr_partial'
  | 'new_input'
  | 'correct'
  | 'stop'
  | 'topic'
  | 'request'
  | 'transition'
  | 'takeover'
  | 'pause'
  | 'end'
  | 'media'
  | 'recovered'
  | 'realtime_cancelled'

export type TurnCaseInfo = {
  // Persist only decisions that cannot be reconstructed from the committed
  // transcript. Acknowledgements and normal replies already have timestamps.
  orchestration?: {
    reason:
      | InterruptCause
      | 'timeout'
      | 'empty'
      | 'model_failed'
      | 'model_unavailable'
      | 'realtime_pending'
      | 'save_failed'
      | 'handoff'
      | 'human'
    at: number
  }
  safety?: import('./agentPolicy.ts').TurnSafety
  recognition?: SpeechAssessment
  modelDecision?: ModelDecision
  voiceRouting?: import('./sim.ts').VoiceDecision
  dispatch?: {
    calls?: TurnCall[]
    dropped?: number
    direct: number
    prepared: number
    reused: number
    partial: number
    bound: number
    planMs: number
  }
  promptVersion?: string
  policyVersion?: string
  model?: { id: string; name: string; failed: boolean }
  latency?: number
  simDownlinkMs?: number
  // Peak decoded PCM waiting in the elected model queue, excluding transport buffers.
  modelQueuePeakBytes?: number
  // Cumulative SIM queue handoff, before playback ACKs. durationMs measures the first phrase.
  voicePhrase?: { characters: number; count: number; durationMs: number; windows?: VoiceWindow[] }
  firstToken?: number
  // Staff-only output fragment. Never project as an answer or imply playback.
  interruptedSpeech?: string
  interrupted?: true
  backchannel?: true
}
// A present record with no closures means that this turn kept the previous
// context. Only legacy turns need to reinterpret the original utterance.
export type IntentChange = {
  policyVersion: string
  boundary?: 'context' | 'topic'
  closed?: string[]
}
export type Message = {
  // Visible in the transcript, never reusable as model context. A guided
  // answer is only authorized for the original call and evidence snapshot.
  guided?: true
  intentChange?: IntentChange
  inherited?: true
  injected?: true
  caseInfo?: TurnCaseInfo
  id: string
  clientMessageId?: string
  turnId?: string
  role: 'user' | 'assistant' | 'operator' | 'system'
  text: string
  createdAt: number
  attachments?: Attachment[]
  streaming?: boolean
  model?: string
  source?: { title: string; scope: 'platform' | 'tenant' }
  card?: import('./cards.ts').CardSnapshot
}
export type TurnReview = { at: number; by: string }
export type Session = {
  answerPreference?: import('./agentPolicy.ts').AnswerPreference
  brief?: import('./sessionBrief.ts').SessionBrief
  fork?: { sessionId: string; messageId: string; context?: string }
  sandbox?: boolean
  turnReviews?: Record<string, TurnReview>
  pendingReply?: { turnId: string; startedAt: number; text: string }
  id: string
  name: string
  avatar?: string
  channel: Channel
  agentId: string
  status: 'active' | 'human' | 'paused' | 'ended'
  messages: Message[]
  intents: Intent[]
  createdAt: number
  updatedAt: number
  unread?: number
  latencyMs?: number
  simulation?: { delayMs: number; fail: boolean; sandbox?: import('./sandbox.ts').Sandbox }
  sandboxOrders?: Order[]
  demo?: boolean
  [key: string]: unknown
}
