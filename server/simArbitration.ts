import type { Session, State } from '../shared.ts'
import { simGreetings, type SimDevice } from '../sim.ts'
import { speechKey } from '../speech.ts'
import { planTurn } from './intent.ts'
import type { RealtimeReply } from './realtime.ts'

type Decision =
  | { engine: 'cascade'; text: string; reason: string }
  | { engine: 'realtime'; text: string; reason: string; reply: RealtimeReply }
type Request = {
  device: SimDevice
  state: State
  session: Session
  signal: AbortSignal
  recognize: () => Promise<string>
  realtime: (
    signal: AbortSignal,
    context: { role: 'user' | 'assistant'; text: string }[],
  ) => Promise<RealtimeReply>
}

// If no realtime candidate could win, do not send customer audio or
// history to a second provider. Eligibility can change during recognition.
function eligible(device: SimDevice, state: State, session: Session) {
  if (
    device.greetings?.length === 0 ||
    session.status !== 'active' ||
    session.pendingReply ||
    session.intents.some((i) => i.status === 'missing' && !i.contextClosed)
  )
    return false
  const agent = state.agents.find((a) => a.id === session.agentId)
  return !!agent?.enabled && !agent.topic?.enabled
}
function canUseRealtime(device: SimDevice, state: State, session: Session, text: string) {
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

// Realtime can draft audio but cannot dispatch tools. Only the selected cascade
// goes on to runtime.send. Approved tools therefore have one execution path.
export async function arbitrate({
  device,
  state,
  session,
  signal,
  recognize,
  realtime,
}: Request): Promise<Decision> {
  signal.throwIfAborted()
  if (device.engine === 'cascade' || session.status === 'human') {
    return {
      engine: 'cascade',
      reason: session.status === 'human' ? 'human' : 'configured',
      text: await recognize(),
    }
  }
  if (device.engine === 'parallel' && !eligible(device, state, session))
    return { engine: 'cascade', reason: 'policy', text: await recognize() }
  const own = new AbortController()
  const context = session.messages
    .slice(-8)
    .flatMap((m) =>
      (m.role === 'user' || m.role === 'assistant') && !m.streaming && m.text.trim()
        ? [{ role: m.role, text: m.text.slice(0, 600) }]
        : [],
    )
  const pending = realtime(AbortSignal.any([signal, own.signal]), context)
    .then((result) => {
      const length = 'audio' in result ? result.audio.length : result.bytes
      if (
        length > 8 * 1024 * 1024 ||
        !length ||
        !result.text.trim() ||
        result.text.length > 12000 ||
        !result.transcript.trim() ||
        result.transcript.length > 12000
      )
        return
      return result
    })
    .catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  try {
    if (device.engine === 'realtime') {
      const reply = await pending
      signal.throwIfAborted()
      if (!reply) throw new Error('端到端语音服务不可用')
      return { engine: 'realtime', text: reply.transcript, reply, reason: 'configured' }
    }
    // The primary recognizer is authoritative. Never wait on speculative audio
    // before a business turn, a transfer, a correction or an ambiguous request.
    const text = await recognize()
    signal.throwIfAborted()
    if (!text || !canUseRealtime(device, state, session, text))
      return { engine: 'cascade', text, reason: 'policy' }
    let timeout = false
    const reply = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          timeout = true
          resolve(undefined)
        }, device.arbitrationMs ?? 350)
      }),
    ])
    signal.throwIfAborted()
    if (!reply) return { engine: 'cascade', text, reason: timeout ? 'timeout' : 'unavailable' }
    if (speechKey(text) !== speechKey(reply.transcript) || !canUseRealtime(device, state, session, text))
      return { engine: 'cascade', text, reason: 'disagreement' }
    return { engine: 'realtime', text, reply, reason: 'greeting' }
  } finally {
    clearTimeout(timer)
    own.abort()
  }
}
