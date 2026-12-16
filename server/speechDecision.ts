import { speechEvidence, type Interruption } from '../speech.ts'
import type { State } from '../shared.ts'
import type { SpeechDecision } from '../workspaceContracts.ts'
import { effectivePolicy } from './intent.ts'

// Both microphone transports return a decision for one transcript. The
// workspace vocabulary and per-agent policy stay on the server.
export function speechDecision(
  state: State,
  agentId: string,
  text: string,
  partial: boolean,
  config: Interruption = state.interruption,
): SpeechDecision {
  return {
    mode: effectivePolicy(state, agentId).allowInterrupt ? config.mode : 'off',
    kind: speechEvidence(text, config, partial),
  }
}
