import type { Match } from '../knowledge.ts'
import type { RecognitionEvidence } from '../recognition.ts'
import type { Agent, Session, State } from '../shared.ts'
import type { VoicePreview } from '../voiceOrchestration.ts'
import { eligibleForReads } from './agentReads.ts'
import { planTurn, effectivePolicy } from './intent.ts'
import { classifyInput } from './turnPlanning.ts'
import { detectInjection } from './turnSafety.ts'
import { plainVoiceTurn } from './turnVoice.ts'
import { assessTurnRecognition } from './turnRecognition.ts'

// First utterance of a fresh call, with draft flow and confidence settings.
// Never construct a runtime, a task, a provider or a session row.
export function voicePreview(
  state: State,
  agent: Agent,
  text: string,
  search?: (text: string) => Match[],
  evidence?: RecognitionEvidence,
): VoicePreview {
  const empty = { intents: [], calls: [], approval: false }
  if (detectInjection(text)) return { ...empty, path: 'restricted' }
  const session: Session = {
    id: 'preview',
    agentId: agent.id,
    channel: 'voice',
    status: 'active',
    name: '',
    intents: [],
    messages: [],
    createdAt: 0,
    updatedAt: 0,
  }
  const ctx = { ...state, agents: state.agents.map((a) => (a.id === agent.id ? agent : a)) }
  const recognition =
    evidence && assessTurnRecognition(ctx, session, agent, state.interruption, text, evidence)?.decision
  if (recognition === 'low' || recognition === 'conflict') return { ...empty, path: 'clarify', recognition }
  if (classifyInput(agent, text, state.interruption, false, state.rules).control)
    return { ...empty, path: 'control', recognition }
  const plans = planTurn(ctx, agent.id, text, session, search)
  const policy = effectivePolicy(ctx, agent.id)
  const calls = plans.flatMap((p) => p.calls)
  const path = plans.some((p) => p.intent.status === 'missing')
    ? 'clarify'
    : calls.length || plans.some((p) => p.handoff !== undefined)
      ? 'business'
      : agent.topic?.enabled ||
          policy.approval === 'all' ||
          plans[0].replyPolicy === 'guard' ||
          !plainVoiceTurn(session, plans)
        ? 'restricted'
        : eligibleForReads(agent, session, plans, text)
          ? 'reads'
          : 'plain'
  return {
    path,
    recognition,
    intents: plans.map((p) => p.intent.type),
    calls: calls.map((step) => step.id),
    approval: calls.some((step) => step.approval),
  }
}
