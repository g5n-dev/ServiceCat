import { uncertainRecognition, type Transcription } from '../recognition.ts'
import type { Session, State } from '../shared.ts'
import type { SimDevice } from '../sim.ts'
import { voiceHistory, voiceRouting, type HistoryFilter } from './voiceRouting.ts'
import { speechKey } from '../speech.ts'
import { canUseRealtime } from './voicePolicy.ts'
import { Stage, Frame } from './voiceFrames.ts'
import { voicePipeline, type Processors, type VoicePipeline } from './voicePipeline.ts'
import type { RealtimeReply, RealtimeRedirect, RealtimeGate } from './realtime.ts'

type Decision =
  | ({ output: 'workspace' | 'operator'; input: 'asr' | 'realtime'; reason: string } & Transcription)
  | { output: 'native'; input: 'asr' | 'realtime'; text: string; reason: string; reply: RealtimeReply }
type Request = Processors & {
  pipeline?: VoicePipeline
  device: SimDevice
  state: State
  session: Session
  signal: AbortSignal
  historyFilter?: HistoryFilter | false
  recognize: (model: (name: string) => void) => Promise<string | Transcription>
  realtime: (
    signal: AbortSignal,
    context: { role: 'user' | 'assistant'; text: string }[],
    submitted: (model: string, messages: number, voice?: string) => void,
    gate?: RealtimeGate,
  ) => Promise<RealtimeReply | RealtimeRedirect>
}

type Route = ReturnType<typeof voiceRouting>
function valid(reply: RealtimeReply) {
  if ('stream' in reply) return !reply.stream.invalid()
  const length = 'audio' in reply ? reply.audio.length : reply.bytes
  return (
    length > 0 &&
    length <= 8 * 1024 * 1024 &&
    !!reply.text.trim() &&
    reply.text.length <= 12000 &&
    !!reply.transcript.trim() &&
    reply.transcript.length <= 12000
  )
}

async function recognize(request: Request, route: Route): Promise<Transcription> {
  route.cascade.begin()
  const result = await request.recognize(route.cascade.submitted)
  request.signal.throwIfAborted()
  const transcript = typeof result === 'string' ? { text: result } : result
  route.cascade.finish(!!transcript.text)
  return transcript
}

// A cascade-only opt-in. The recognizer owns the text even if the greeting
// wins playback. Audio can leave the service before we know it is a greeting.
async function withGreetingCandidate(
  request: Request,
  route: Route,
  pipeline: VoicePipeline,
  context: ReturnType<typeof voiceHistory>,
): Promise<Decision> {
  const { device, state, session, signal, realtime } = request
  const own = new AbortController()
  const last = session.messages.at(-1)
  const count = session.messages.length
  const changed = () => session.messages.length !== count || session.messages.at(-1) !== last
  route.realtime.begin()
  const pending = realtime(AbortSignal.any([signal, own.signal]), context, route.realtime.submitted)
    .then((result) => {
      if (own.signal.aborted) {
        if ('stream' in result) result.stream.cancel()
        return
      }
      const ok = !('redirect' in result) && valid(result)
      route.realtime.finish(ok)
      if (ok) return result
    })
    .catch(() => {
      if (!own.signal.aborted) route.realtime.finish(false)
      return undefined
    })
  let timer: NodeJS.Timeout | undefined
  let streaming = false
  try {
    // The primary recognizer is authoritative. Never wait on speculative audio
    // before a business turn, a transfer, a correction or an ambiguous request.
    const transcript = await recognize(request, route)
    const { text, recognition } = transcript
    signal.throwIfAborted()
    if (changed()) return { output: 'workspace', input: 'asr', ...transcript, reason: 'changed' }
    const uncertain = () =>
      recognition &&
      uncertainRecognition(
        recognition,
        state.agents.find((a) => a.id === session.agentId)?.clarification?.minConfidence,
      )
    if (!text || uncertain() || !canUseRealtime(device, state, session, text))
      return { output: 'workspace', input: 'asr', ...transcript, reason: 'policy' }
    pipeline.push(Frame.Eligible)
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
      return { output: 'workspace', input: 'asr', ...transcript, reason: timeout ? 'timeout' : 'unavailable' }
    if (changed() || uncertain() || !canUseRealtime(device, state, session, text))
      return { output: 'workspace', input: 'asr', ...transcript, reason: 'changed' }
    if (speechKey(text) !== speechKey(reply.transcript))
      return { output: 'workspace', input: 'asr', ...transcript, reason: 'disagreement' }
    streaming = 'stream' in reply
    return { output: 'native', input: 'asr', text, reply, reason: 'greeting' }
  } finally {
    clearTimeout(timer)
    if (!streaming) own.abort()
  }
}

async function select(request: Request, route: Route, pipeline: VoicePipeline): Promise<Decision> {
  const { initial } = pipeline
  const { device, signal, historyFilter, session } = request
  if (initial === Stage.Recognize || initial === Stage.Transcribe) {
    const transcript = await recognize(request, route)
    pipeline.push(Frame.Final)
    const reason =
      initial === Stage.Transcribe ? 'human' : route.plan.greetingCandidate ? 'policy' : 'configured'
    return {
      output: initial === Stage.Transcribe ? 'operator' : 'workspace',
      input: 'asr',
      reason,
      ...transcript,
    }
  }
  const context = historyFilter === false ? [] : voiceHistory(session, device, historyFilter)
  if (initial === Stage.CheckGreeting) {
    const decision = await withGreetingCandidate(request, route, pipeline, context)
    signal.throwIfAborted()
    pipeline.push(decision.output === 'native' ? Frame.Native : Frame.Workspace)
    return decision
  }
  return realtimePrimary(request, route, pipeline, context)
}

async function realtimePrimary(
  request: Pick<Request, 'signal' | 'realtime'>,
  route: Route,
  pipeline: VoicePipeline,
  context: ReturnType<typeof voiceHistory>,
): Promise<Decision> {
  const { signal } = request
  const { initial } = pipeline
  route.realtime.begin()
  const reply = await request.realtime(signal, context, route.realtime.submitted, pipeline.gate)
  signal.throwIfAborted()
  route.realtime.finish(true)
  const text = reply.transcript
  if ('redirect' in reply) {
    pipeline.redirect(text)
    return { output: 'workspace', input: 'realtime', text, reason: 'intent' }
  }
  if (!valid(reply)) throw Error('端到端语音服务不可用')
  if (!pipeline.admit(text)) {
    if ('stream' in reply) reply.stream.cancel()
    pipeline.redirect(text)
    return { output: 'workspace', input: 'realtime', text, reason: 'intent' }
  }
  const reason = initial === Stage.Direct ? 'configured' : initial === Stage.Inspect ? 'greeting' : 'guided'
  return { output: 'native', input: 'realtime', text, reply, reason }
}

// Both adapters must acquire the same single-use right to dispatch. A
// transcript-only handoff skips ASR and reaches the normal workspace once.
export async function arbitrate(request: Request) {
  const { device, state, session, signal } = request
  signal.throwIfAborted()
  const pipeline = request.pipeline ?? voicePipeline(device, state, session, signal, request)
  const route = voiceRouting(device)
  const choice = await select(request, route, pipeline)
  signal.throwIfAborted()
  const guidance = pipeline.take()
  const routing = route.snapshot(choice.output, choice.input, choice.reason)
  if (guidance) routing.guidance = guidance
  // Historical consumers use this key for the renderer, not for routing.
  const engine = choice.output === 'native' ? ('realtime' as const) : ('cascade' as const)
  return { ...choice, engine, routing, dispatch: pipeline.dispatch() }
}
