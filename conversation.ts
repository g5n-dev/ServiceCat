export type { TurnCall } from './routing.ts'
import type { Intent, TurnCall } from './routing.ts'
import type { Order } from './execution.ts'

export type Channel = 'sim' | 'chat' | 'voice' | 'phone' | 'avatar' | 'webhook' | 'wechat'
// Telephony and assignment are independent. A connected call can move from
// AI to a human without losing its direction, purpose or connection time.
export type PhoneCall = {
  direction: 'inbound' | 'outbound'
  phase: 'ringing' | 'confirming' | 'connected' | 'ended'
  contactId?: string
  purpose?: string
  connectedAt?: number
  confirmedAt?: number
  endedAt?: number
  outcome?: 'no_answer' | 'rejected' | 'cancelled' | 'declined' | 'opted_out' | 'completed' | 'hung_up'
}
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

// Positions in a possible plan are local to the current hypothesis. They
// carry no executable IDs, slot values or tool arguments.
export type PreviewPlan = {
  count: number
  items: { type: string; priority?: number; parent?: number; missing?: string; approval?: true }[]
}

// Keep only the presentation fields. A malformed or legacy projection
// cannot inject a parent from another turn, IDs or provisional values.
export function readPreviewPlan(raw: unknown): PreviewPlan | undefined {
  if (!raw || typeof raw !== 'object') return
  const { count, items } = raw as PreviewPlan
  if (
    !Number.isSafeInteger(count) ||
    count < 2 ||
    !Array.isArray(items) ||
    items.length !== Math.min(8, count) ||
    !items.every((r) => typeof r?.type === 'string')
  )
    return
  return {
    count,
    items: items.map((r, n) => ({
      type: r.type,
      ...(Number.isSafeInteger(r.priority) && { priority: r.priority }),
      ...(r.approval === true && { approval: true as const }),
      ...(Number.isInteger(r.parent) && r.parent! > 0 && r.parent! <= n && { parent: r.parent }),
      ...((r.missing === 'address' || r.missing === 'orderId') && { missing: r.missing }),
    })),
  }
}

// Staff-only changes that survive rotation of the short event window. Slot
// versions distinguish corrections without retaining unsubmitted values.
export type PreviewStep = {
  id: string
  plan?: PreviewPlan
  limited?: true
  // True for a missing prefix, otherwise the immediately preceding omitted
  // event ID. Live history may still contain that event until it rotates out.
  gapBefore?: true | string
  at: number
  revision: number
  type: string
  slots?: Record<string, number>
  inquiry?: string
  missing?: string[]
  source?: 'rules' | 'model' | 'both'
  labels?: string[]
}
export type PreviewHistory = { steps: PreviewStep[]; truncated?: true }

// Staff-only receipt for a participant in a compound utterance. The range
// is a UTF-16 slice of the committed user message, never of a draft.
export type IntentRegistration = {
  intentId: string
  eventId: string
  at: number
  decision: string
  range?: [number, number]
}

export type TurnCaseInfo = {
  registrations?: IntentRegistration[]
  paths?: import('./flowEvidence.ts').FlowPath[]
  previews?: PreviewHistory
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
  // A manually handled input stays in the transcript but cannot authorize
  // a model or a tool. The first business turn after resumption starts fresh.
  humanOnly?: true
  aiResumed?: true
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
  playbackPause?: true
  // References only. Tasks and their receipts stay on the originating turn.
  continuedFrom?: string
  continuedIntentIds?: string[]
  continuationChoice?: { type: string; ruleId?: string; incompleteOrder?: true }
  // The user's words stay in the original message. A follow-up may only
  // refer to an earlier request in this same session.
  // Link a fee clarification only to a unique earlier request in this
  // session. The current status is always read from the task journal.
  feeClarification?: {
    operation: NonNullable<Intent['inquiryFor']>
    orderId: string
    intentId?: string
    combined?: true
  }
  feeWithoutOrder?: { operation: NonNullable<Intent['inquiryFor']>; combined?: true }
  // Customer confirmed retention of a previously unrecognized reply.
  retainedWithdrawal?: { intentId: string; answerId: string }
  retainedWithdrawals?: { intentId: string; answerId: string }[]
  orderClarification?: {
    kind: 'condition' | 'withdraw' | 'order' | 'repeat'
    intentIds?: string[]
    sourceId?: string
  }
}

// The planner, knowledge filter and staff view must agree on which intents
// were selected. Reject the whole reference if any member is missing.
export function continuationIntents(info: TurnCaseInfo | undefined, intents: Intent[]): Intent[] {
  const { continuedFrom: origin, continuedIntentIds: ids } = info ?? {}
  if (!origin || !Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length)
    return []
  const selected = intents.filter((i) => i.messageId === origin && ids.includes(i.id))
  return selected.length === ids.length && new Set(selected.map((i) => i.id)).size === ids.length
    ? selected
    : []
}

// In a mixed turn the pending write stays on its source turn. Its place in
// the new plan is the gap in the ranks of this turn's independent intents.
export function combinedTurnIntents(own: Intent[], continued: Intent[]) {
  if (!own.length) return continued
  if (!continued.length) return own
  const result = own.toSorted((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
  const gap = result.findIndex((item, index) => (item.rank ?? 0) > index + 1)
  result.splice(gap < 0 ? result.length : gap, 0, ...continued)
  return result
}

// A present record with no closures means that this turn kept the previous
// context. Only legacy turns need to reinterpret the original utterance.
export type IntentChange = {
  policyVersion: string
  boundary?: 'context' | 'topic'
  closed?: string[]
  // No longer an implicit continuation target. An existing task can
  // remain active even though a later bare order number cannot select it.
  retired?: string[]
}
export type Message = {
  // An authenticated live socket owns playback. Do not auto-synthesize the SSE copy.
  nativeVoice?: true
  // Visible in the transcript, never reusable as model context. A guided
  // answer is only authorized for the original call and evidence snapshot.
  guided?: true
  intentChange?: IntentChange
  inherited?: true
  injected?: true
  outcome?: 'uncertain' | 'executed' | 'not_executed'
  caseInfo?: TurnCaseInfo
  id: string
  clientMessageId?: string
  turnId?: string
  role: 'user' | 'assistant' | 'operator' | 'system'
  text: string
  createdAt: number
  attachments?: Attachment[]
  streaming?: boolean
  // Call setup and permission exchanges are transcript evidence only.
  phoneControl?: true
  // A retained fragment is readable, but never a completed answer.
  interrupted?: boolean
  playbackPause?: true
  model?: string
  source?: { title: string; scope: 'platform' | 'tenant' }
  card?: import('./cards.ts').CardSnapshot
}
export type TurnReview = { at: number; by: string }
export type Session = {
  answerPreference?: import('./agentPolicy.ts').AnswerPreference
  brief?: import('./sessionBrief.ts').SessionBrief
  fork?: { sessionId: string; messageId: string; context?: string }
  // Offset in the append-only intent journal, not a wall-clock timestamp.
  aiIntentStart?: number
  awaitingAiTurn?: true
  sandbox?: boolean
  turnReviews?: Record<string, TurnReview>
  pendingReply?: { turnId: string; startedAt: number; text: string }
  id: string
  name: string
  avatar?: string
  channel: Channel
  phone?: PhoneCall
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
