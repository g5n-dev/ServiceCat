import type { VoicePhrase } from './turnVoice.ts'
import type { Uplink } from './simUplink.ts'
import { simResponse, type Delivery } from './simResponse.ts'
import type { SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createGateway } from './gateway.ts'
import type { createRuntime } from './runtime.ts'
import type { voiceQueue } from './voiceQueue.ts'
import { speechDecision } from './speechDecision.ts'
import { realtimeTurn } from './realtime.ts'
import { arbitrate } from './simArbitration.ts'
import type { Transcription } from '../recognition.ts'
import { transcribeWithEvidence } from './model-transport.ts'

export type CallContext = {
  d: SimDevice
  session: Session
  store: ReturnType<typeof openStore>
  gateway: ReturnType<typeof createGateway>
  runtime: ReturnType<typeof createRuntime>
  schedule: ReturnType<typeof voiceQueue>
}
type Dialogue = CallContext &
  Delivery & {
    voicePhrase?: VoicePhrase
    pcm24: boolean
    remember: (speechId: string, endpoint: number) => void
    discardReplies: () => void
    resume: (speechId: string) => void
    event: (name: string, data: Record<string, unknown>) => void
  }

// Convert one completed speech segment into one committed conversation turn.
// Media queues, ACKs and wire formats live outside this boundary.
export function simDialogue({
  d,
  pcm24,
  session,
  store,
  gateway,
  runtime,
  schedule,
  voicePhrase,
  remember,
  discardReplies,
  resume,
  event,
  failure,
  playLive,
  flush,
}: Dialogue) {
  const accept = simResponse({ session, store, failure, playLive, flush })
  return async function recognize(
    wav: Buffer<ArrayBuffer> | Uplink,
    speechId: string,
    endpoint: number,
    signal: AbortSignal,
  ) {
    const choice = await arbitrate({
      device: d,
      state: store.state,
      session,
      signal,
      // An incremental uplink has already submitted its filtered history.
      historyFilter: Buffer.isBuffer(wav) ? runtime.historyFilter : false,
      realtime: (requestSignal, context, submitted) =>
        !Buffer.isBuffer(wav)
          ? wav.reply(submitted)
          : realtimeTurn(
              wav,
              requestSignal,
              d.provider,
              context,
              pcm24,
              submitted,
              pcm24 && process.env.SERVICECAT_REALTIME_INCREMENTAL !== '0',
            ),
      recognize: async (selected) => {
        signal.throwIfAborted()
        if (!Buffer.isBuffer(wav)) throw Error('Capture no longer current')
        const model = gateway.resolve('asr')
        selected(model.config.model)
        const url = new URL(model.config.baseUrl)
        const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        let result: Transcription = { text: '' }
        await schedule(local ? url.protocol + '//' + url.port : '', false, signal, async () => {
          const start = performance.now()
          result = await transcribeWithEvidence(model, wav, 'audio/wav', signal)
          result.text = result.text.trim()
          signal.throwIfAborted()
          if (result.text.length > 12000) throw new Error('transcript too long')
          event('asr.completed', {
            speechId,
            model: model.config.model,
            bytes: wav.length,
            queueMs: Math.round(start - endpoint),
            latencyMs: Math.round(performance.now() - start),
          })
        })
        return result
      },
    })
    const live = choice.engine === 'realtime' && 'stream' in choice.reply ? choice.reply.stream : undefined
    let handedOff = false
    try {
      const { text } = choice
      if (signal.aborted || !['active', 'human'].includes(session.status)) return
      // A provider can finish in the same tick as a takeover. Never relabel
      // an unplayed realtime reply as a successful workspace recognition.
      if (session.status === 'human' && choice.engine === 'realtime') return resume(speechId)
      if (!text && !live) return resume(speechId)
      const human = session.status === 'human'
      const engine = human ? 'cascade' : choice.engine
      const route = {
        engine,
        mode: d.engine,
        provider: engine === 'realtime' ? d.provider : 'workspace',
        reason: human ? 'human' : choice.reason,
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
      if (decision.mode !== 'off' && decision.kind !== 'backchannel') discardReplies()
      resume(speechId)
      remember(speechId, endpoint)
      if (human || choice.engine === 'realtime') {
        const reply = !human && choice.engine === 'realtime' ? choice.reply : undefined
        const completion = accept(speechId, text, voiceRouting, endpoint, signal, reply)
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
}
