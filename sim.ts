// Public view only. The outbound allow list and the device bearer stay on the server.
export type SimDevice = {
  id: string
  agentId: string
  status: 'offline' | 'idle' | 'ringing' | 'dialing' | 'answering' | 'connected' | 'ending'
  canDial: boolean
  autoAnswer?: boolean
  callId?: string
  sessionId?: string
  startedAt?: number
  rxBytes: number
  txBytes: number
}
