// Public workspace identity and stream payloads. Keep account storage and authentication server-side.
export const workspaceRoles = ['admin', 'operator', 'agent', 'customer'] as const
export type Role = (typeof workspaceRoles)[number]
export type User = { id: string; name: string; role: Role }
export type Token = { sessionId: string; messageId: string; text: string }
export type VoiceMethod = 'cascade' | 'hybrid' | 'native'
export type VoiceEstimate = {
  labels: string[]
  source: 'rules' | 'model' | 'both'
  missing?: string[]
}
export type PublicVoice = {
  asr: boolean
  tts: boolean
  mode: import('./speech.ts').Interruption['mode']
  realtime?: boolean
  earlyVoice?: boolean
}
export type SpeechDecision = { mode: PublicVoice['mode']; kind: import('./speech.ts').SpeechKind }
