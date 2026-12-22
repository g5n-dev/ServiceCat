import type { Intent } from './routing.ts'
import type { Order } from './execution.ts'

export type Channel = 'chat' | 'voice' | 'phone' | 'avatar' | 'webhook' | 'wechat'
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
export type TurnCaseInfo = {
  promptVersion?: string
  policyVersion?: string
  model?: { id: string; name: string; failed: boolean }
  latency?: number
  firstToken?: number
  interrupted?: true
  backchannel?: true
  playbackPause?: true
  // References only. Tasks and their receipts stay on the originating turn.
  continuedFrom?: string
  continuedIntentIds?: string[]
  continuationChoice?: { type: string; ruleId?: string }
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

export type Message = {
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
