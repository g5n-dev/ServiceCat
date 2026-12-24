import { randomUUID } from 'node:crypto'
import type { SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createGateway } from './gateway.ts'
import type { createRuntime } from './runtime.ts'
import type { voiceQueue } from './voiceQueue.ts'
import { speechDecision } from './speechDecision.ts'
import { realtimeTurn, type RealtimeReply } from './realtime.ts'
import { arbitrate } from './simArbitration.ts'
import { transcribe } from './model-transport.ts'

export type CallContext = {
  d: SimDevice
  session: Session
  store: ReturnType<typeof openStore>
  gateway: ReturnType<typeof createGateway>
  runtime: ReturnType<typeof createRuntime>
  schedule: ReturnType<typeof voiceQueue>
}
type Dialogue = CallContext & {
  pcm24: boolean
  remember: (speechId: string, endpoint: number) => void
  discardReplies: () => void
  resume: (speechId: string) => void
  event: (name: string, data: Record<string, unknown>) => void
  failure: (stage: 'dispatch', turnId: string) => void
  flush: (reply: { id: string; reply: RealtimeReply }) => void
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
  remember,
  discardReplies,
  resume,
  event,
  failure,
  flush,
}: Dialogue) {
  return async function recognize(
    wav: Buffer<ArrayBuffer>,
    speechId: string,
    endpoint: number,
    signal: AbortSignal,
  ) {
    const choice = await arbitrate({
      device: d,
      state: store.state,
      session,
      signal,
      realtime: (requestSignal, context, submitted) =>
        realtimeTurn(wav, requestSignal, d.provider, context, pcm24, submitted),
      recognize: async (selected) => {
        signal.throwIfAborted()
        const model = gateway.resolve('asr')
        selected(model.config.model)
        const url = new URL(model.config.baseUrl)
        const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        let text = ''
        await schedule(local ? url.protocol + '//' + url.port : '', false, signal, async () => {
          const start = performance.now()
          text = (await transcribe(model, wav, 'audio/wav', signal)).trim()
          signal.throwIfAborted()
          if (text.length > 12000) throw new Error('transcript too long')
          event('asr.completed', {
            speechId,
            model: model.config.model,
            bytes: wav.length,
            queueMs: Math.round(start - endpoint),
            latencyMs: Math.round(performance.now() - start),
          })
        })
        return text
      },
    })
    const { text } = choice
    if (signal.aborted || !['active', 'human'].includes(session.status)) return
    // A provider can finish in the same tick as a takeover. Never relabel
    // an unplayed realtime reply as a successful workspace recognition.
    if (session.status === 'human' && choice.engine === 'realtime') return resume(speechId)
    if (!text) return resume(speechId)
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
      const answerId = randomUUID()
      const latency = Math.round(performance.now() - endpoint)
      store.commitSession(
        session,
        () => {
          session.messages.push({
            id: speechId,
            clientMessageId: speechId,
            turnId: speechId,
            createdAt: Date.now(),
            role: 'user',
            text,
            caseInfo: { voiceRouting, ...(reply && { latency }) },
          })
          session.updatedAt = Date.now()
          if (reply) {
            store.emit('message.received', session.id, { messageId: speechId, turnId: speechId })
            session.messages.push({
              id: answerId,
              turnId: speechId,
              createdAt: Date.now(),
              role: 'assistant',
              text: reply.text,
              model: d.provider + ' Realtime',
            })
            session.latencyMs = latency
            store.emit('response.generated', session.id, {
              turnId: speechId,
              messageId: answerId,
              durationMs: latency,
            })
          } else {
            session.unread = (session.unread || 0) + 1
            store.emit('message.user', session.id, { messageId: speechId, turnId: speechId })
          }
        },
        speechId,
      )
      if (reply) flush({ id: answerId, reply })
    } else {
      // Preserve ASR order but let runtime interrupt a slow generation when permitted.
      const result = runtime.send(
        session.id,
        text,
        [],
        { id: speechId, clientMessageId: speechId },
        voiceRouting,
      )
      if (decision.mode === 'off') await result
      else
        void result.catch(() => {
          if (!signal.aborted) failure('dispatch', speechId)
        })
    }
  }
}
