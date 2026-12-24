// Public view only. The outbound allow list and the device bearer stay on the server.
export type SimDevice = {
  id: string
  agentId: string
  status: 'offline' | 'idle' | 'ringing' | 'dialing' | 'answering' | 'connected' | 'ending'
  canDial: boolean
  engine: 'cascade' | 'realtime' | 'parallel'
  provider: 'openai' | 'dashscope'
  ready: boolean
  autoAnswer?: boolean
  allowedEngines?: SimDevice['engine'][]
  arbitrationMs?: number
  greetings?: string[]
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
