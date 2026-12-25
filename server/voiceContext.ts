import type { SimDevice, voicePlan } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createGateway } from './gateway.ts'
import type { createRuntime } from './runtime.ts'
import type { voiceQueue } from './voiceQueue.ts'

export type CallContext = {
  d: SimDevice
  // Frozen selection for the call. Live roles and policy still narrow each turn.
  plan: ReturnType<typeof voicePlan>
  session: Session
  store: ReturnType<typeof openStore>
  gateway: ReturnType<typeof createGateway>
  runtime: ReturnType<typeof createRuntime>
  schedule: ReturnType<typeof voiceQueue>
}

export type VoiceEvent = (name: string, data: Record<string, unknown>) => void
