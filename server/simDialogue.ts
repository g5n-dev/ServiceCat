import type { VoicePhrase } from './turnVoice.ts'
import { voiceEngines } from './voiceEngines.ts'
import type { CallContext, VoiceEvent } from './voiceContext.ts'
import { interruptionAction } from '../speech.ts'
export type { CallContext } from './voiceContext.ts'
import { simResponse, type Delivery } from './simResponse.ts'
import { speechDecision } from './speechDecision.ts'
type Dialogue = CallContext &
  Delivery & {
    voicePhrase?: VoicePhrase
    pcm24: boolean
    connection?: AbortSignal
    remember: (speechId: string, endpoint: number) => void
    discardReplies: () => void
    resume: (speechId: string) => void
    event: VoiceEvent
  }

// Convert one completed speech segment into one committed conversation turn.
// Media queues, ACKs and wire formats live outside this boundary.
export function simDialogue(options: Dialogue) {
  const {
    d,
    session,
    store,
    runtime,
    voicePhrase,
    remember,
    discardReplies,
    resume,
    event,
    failure,
    playLive,
    flush,
  } = options
  const engines = voiceEngines(options, options.connection, (text) => {
    const decision = speechDecision(store.state, session.agentId, text, false)
    // A semantic hold can stop as soon as the provider resolves the input,
    // without waiting for a model to emit the first byte of its answer.
    if (
      decision.mode === 'semantic' &&
      interruptionAction(decision.mode, decision.kind, true) === 'interrupt'
    )
      discardReplies()
  })
  const accept = simResponse({ session, store, failure, playLive, flush })
  async function recognize(...args: Parameters<typeof engines.run>) {
    const [, speechId, endpoint, signal] = args
    const choice = await engines.run(...args)
    const live = choice.engine === 'realtime' && 'stream' in choice.reply ? choice.reply.stream : undefined
    let handedOff = false
    try {
      const { text } = choice
      if (signal.aborted || !['active', 'human'].includes(session.status)) return
      // A provider can finish in the same tick as a takeover. Never relabel
      // an unplayed realtime reply as a successful workspace recognition.
      if (session.status === 'human' && choice.engine === 'realtime') return resume(speechId)
      if (!text && !live) return resume(speechId)
      const human = session.status === 'human' || choice.reason === 'human'
      const engine = human ? 'cascade' : choice.engine
      const route = {
        engine,
        mode: d.engine,
        provider: engine === 'realtime' ? d.provider : 'workspace',
        reason: human ? 'human' : choice.reason,
      }
      if (human) {
        choice.routing.trigger = 'operator'
        choice.routing.playback = 'operator'
      }
      const voiceRouting = { ...route, ...choice.routing }
      event('voice.arbitrated', { turnId: speechId, speechId, ...route, routing: choice.routing })
      if (choice.reason === 'timeout' || choice.reason === 'unavailable') {
        event('voice.failed', {
          turnId: speechId,
          speechId,
          stage: 'realtime',
          engine: d.engine,
          provider: d.provider,
          reason: choice.reason,
        })
      }
      const decision = speechDecision(store.state, session.agentId, text, false)
      if (interruptionAction(decision.mode, decision.kind, true) === 'interrupt') discardReplies()
      resume(speechId)
      remember(speechId, endpoint)
      if (human || choice.engine === 'realtime') {
        const reply = !human && choice.engine === 'realtime' ? choice.reply : undefined
        const completion = accept(
          speechId,
          text,
          voiceRouting,
          endpoint,
          signal,
          reply,
          human ? undefined : choice.dispatch,
        )
        handedOff = true
        if (decision.mode === 'off' && completion) await completion
      } else {
        // Preserve ASR order but let runtime interrupt a slow generation when permitted.
        const result = runtime.send(
          session.id,
          text,
          [],
          { id: speechId, clientMessageId: speechId },
          voiceRouting,
          voicePhrase,
          choice.recognition,
        )
        if (decision.mode === 'off') await result
        else
          void result.catch(() => {
            if (!signal.aborted) failure('dispatch', speechId)
          })
      }
    } finally {
      if (!handedOff) live?.cancel()
    }
  }
  return Object.assign(recognize, {
    open: engines.open,
    operator: engines.operator,
    preview: engines.preview,
    previewFrames: engines.previewFrames,
  })
}
