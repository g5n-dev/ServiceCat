import type { Session, State } from '../shared.ts'
import { simGreetings, type SimDevice } from '../sim.ts'
import { speechKey } from '../speech.ts'
import { planTurn } from './intent.ts'

// A human seat always consumes workspace ASR and TTS, even for a call
// whose automatic reception requires only a realtime provider.
export function activeVoiceModel(state: State, kind: 'asr' | 'tts') {
  return state.models.some((m) => m.kind === kind && m.active)
}
export function canSimTakeover(state: State) {
  return activeVoiceModel(state, 'asr') && activeVoiceModel(state, 'tts')
}
export function handoffIssue(state: State, session: Session) {
  if (session.channel === 'sim' && session.status === 'active' && !canSimTakeover(state))
    return '当前线路暂时无法转接人工客服，请继续告诉我您的需求。'
}

const pending = new Set(['missing', 'waiting_approval', 'executing', 'provisional'])

// Both greeting arbitration and read-only guidance must defer to a
// workspace with unresolved work, restricted scope or a prescribed flow.
export function nativeAgent(state: State, session: Session) {
  if (
    session.status !== 'active' ||
    session.pendingReply ||
    session.brief ||
    session.fork ||
    session.sandbox ||
    session.simulation ||
    session.demo ||
    session.intents.some((i) => !i.contextClosed && pending.has(i.status))
  )
    return
  const agent = state.agents.find((a) => a.id === session.agentId)
  if (agent?.enabled && !agent.topic?.enabled && !agent.flowId && !agent.assistance?.strictFacts) return agent
}
export function eligible(device: SimDevice, state: State, session: Session) {
  return device.greetings?.length !== 0 && !!nativeAgent(state, session)
}
export function canUseRealtime(device: SimDevice, state: State, session: Session, text: string) {
  if (!eligible(device, state, session)) return false
  const key = speechKey(text)
  if (!(device.greetings ?? simGreetings).some((phrase) => speechKey(phrase) === key)) return false
  const plans = planTurn(state, session.agentId, text, session)
  return (
    plans.length === 1 &&
    plans[0].intent.type === 'unknown' &&
    plans[0].intent.status === 'unknown' &&
    !plans[0].calls.length &&
    plans[0].handoff === undefined &&
    !plans[0].reply
  )
}
