import type { Session, State } from '../shared.ts'
import { simGreetings, type SimDevice } from '../sim.ts'
import { voiceHistory, voiceRouting } from './voiceRouting.ts'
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
  recognize: (model: (name: string) => void) => Promise<string>
  realtime: (
    signal: AbortSignal,
    context: { role: 'user' | 'assistant'; text: string }[],
    submitted: (model: string, messages: number) => void,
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
export async function arbitrate(request: Request) {
  const route = voiceRouting(request.device)
  const choice = await select(request, route)
  request.signal.throwIfAborted()
  return { ...choice, routing: route.snapshot(choice.engine, choice.reason) }
}

async function select(
  { device, state, session, signal, recognize: transcribe, realtime }: Request,
  route: ReturnType<typeof voiceRouting>,
): Promise<Decision> {
  async function recognize() {
    route.cascade.begin()
    const text = await transcribe(route.cascade.submitted)
    route.cascade.finish(!!text)
    return text
  }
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
  const context = voiceHistory(session, device)
  const last = session.messages.at(-1)
  const count = session.messages.length
  const changed = () => session.messages.length !== count || session.messages.at(-1) !== last
  route.realtime.begin()
  const pending = realtime(AbortSignal.any([signal, own.signal]), context, route.realtime.submitted)
    .then((result) => {
      if ('stream' in result) return result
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
    .then((result) => {
      route.realtime.finish(!!result)
      return result
    })
  let timer: NodeJS.Timeout | undefined
  let streaming = false
  try {
    if (device.engine === 'realtime') {
      const reply = await pending
      signal.throwIfAborted()
      if (!reply || ('stream' in reply && reply.stream.invalid())) throw new Error('端到端语音服务不可用')
      streaming = 'stream' in reply
      return { engine: 'realtime', text: reply.transcript, reply, reason: 'configured' }
    }
    // The primary recognizer is authoritative. Never wait on speculative audio
    // before a business turn, a transfer, a correction or an ambiguous request.
    const text = await recognize()
    signal.throwIfAborted()
    if (changed()) return { engine: 'cascade', text, reason: 'changed' }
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
    if (!reply || ('stream' in reply && reply.stream.invalid()))
      return { engine: 'cascade', text, reason: timeout ? 'timeout' : 'unavailable' }
    if (changed() || !canUseRealtime(device, state, session, text))
      return { engine: 'cascade', text, reason: 'changed' }
    if (speechKey(text) !== speechKey(reply.transcript))
      return { engine: 'cascade', text, reason: 'disagreement' }
    streaming = 'stream' in reply
    return { engine: 'realtime', text, reply, reason: 'greeting' }
  } finally {
    clearTimeout(timer)
    if (!streaming) own.abort()
  }
}
