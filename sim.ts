// Public view only. The outbound allow list and the device bearer stay on the server.
export type SimDevice = {
  id: string
  agentId: string
  status: 'offline' | 'idle' | 'ringing' | 'dialing' | 'answering' | 'connected' | 'ending'
  canDial: boolean
  engine: 'cascade' | 'realtime' | 'parallel'
  // Set by the server binding, never by an in-call device message.
  realtimeRouting?: 'direct' | 'intent' | 'guided'
  provider: 'openai' | 'dashscope'
  // Deployment-only second transcription. Never grants reply rights.
  observerProvider?: 'openai' | 'dashscope'
  ready: boolean
  autoAnswer?: boolean
  allowedEngines?: SimDevice['engine'][]
  arbitrationMs?: number
  initialBytes?: number
  computeWindows?: readonly number[]
  greetings?: string[]
  historyLimit?: number
  callId?: string
  sessionId?: string
  startedAt?: number
  lastSeenAt?: number
  disconnectedAt?: number
  disconnectReason?: string
  lastSessionId?: string
  flow?: {
    pcm24?: boolean
    windowBytes: number
    targetBytes: number
    uploadTarget?: number
    adjustments: number
    ackMs?: number
    pendingBytes: number
    peakBytes: number
    droppedFrames: number
    stops: number
    stopMs?: number
    waitMs: number
  }
  rxBytes: number
  txBytes: number
}

// "parallel" is a legacy wire preset. There are only two primary
// architectures. Neither the observer nor a detector is a third engine.
export function voicePlan(device: SimDevice) {
  return {
    primary: device.engine === 'realtime' ? 'realtime' : 'cascade',
    greetingCandidate: device.engine === 'parallel',
    observer: device.observerProvider,
  } as const
}

export function voiceHistoryLimit(device: SimDevice, engine = device.engine) {
  if (engine === 'cascade' || device.provider !== 'openai') return 0
  const direct = engine === 'realtime' && (device.realtimeRouting ?? 'direct') === 'direct'
  return device.historyLimit ?? (direct ? 6 : 0)
}

// Deployments may narrow this list but cannot add a business utterance.
export const simGreetings = [
  '你好',
  '你好啊',
  '您好',
  '喂',
  '嗨',
  '在吗',
  '有人吗',
  '能听到吗',
  '听得见吗',
  '早上好',
  '下午好',
  '晚上好',
  'hello',
  'hi',
  'good morning',
  'good evening',
] as const

// Staff-only decision metadata. Excludes transcript, speculative response, device token and endpoint.
export type VoiceCandidate = {
  voice?: string
  engine: 'cascade' | 'realtime'
  provider: string
  model?: string
  status: 'selected' | 'transcribed' | 'discarded' | 'skipped' | 'failed' | 'timeout' | 'cancelled'
  durationMs?: number
}
// The input source and the owner of the response may differ. Older turn
// records lack this evidence, so readers must not infer it from the device.
export type VoicePath =
  | { trigger: 'workspace'; input: 'asr'; playback: 'tts' }
  | { trigger: 'transcript'; input: 'realtime'; playback: 'tts' }
  | { trigger: 'realtime'; input: 'realtime'; playback: 'audio' }
  | { trigger: 'operator'; input: 'asr' | 'realtime'; playback: 'operator' }

export type VoiceGuidance = {
  early?: boolean
  steps: ('intent' | 'order' | 'logistics' | 'knowledge' | 'clarify' | 'guidance')[]
  status: 'applied' | 'fallback'
  durationMs: number
}

export type VoiceRouting = {
  guidance?: VoiceGuidance
  trigger?: VoicePath['trigger']
  input?: VoicePath['input']
  playback?: VoicePath['playback']
  durationMs: number
  historyMessages: number
  candidates: VoiceCandidate[]
}
export type VoiceDecision = VoiceRouting & {
  mode: SimDevice['engine']
  engine: VoiceCandidate['engine']
  provider: string
  reason: string
}
