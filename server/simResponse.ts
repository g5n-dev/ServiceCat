import { voiceJournal } from './voiceJournal.ts'
import { randomUUID } from 'node:crypto'
import type { Message, Session } from '../shared.ts'
import type { VoiceDecision } from '../sim.ts'
import type { openStore } from './store.ts'
import type { LiveReply, RealtimeReply } from './realtime.ts'

export type Delivery = {
  failure: (stage: 'dispatch' | 'realtime', turnId: string) => void
  playLive: (id: string, reply: LiveReply) => void
  flush: (reply: { id: string; reply?: RealtimeReply }) => void
}

type Channel = Delivery & {
  connection?: AbortSignal
  session: Session
  store: Pick<ReturnType<typeof openStore>, 'commitSession' | 'emit'>
}

// An operator receives a transcript. A buffered model commits both messages
// together. An incremental model must commit the input before any playback,
// and can publish exactly one answer only after the provider's final status.
export function simResponse({ session, store, connection, failure, playLive, flush }: Channel) {
  const { fill } = voiceJournal(session, store, failure)
  return function accept(
    turnId: string,
    text: string,
    voiceRouting: VoiceDecision,
    endpoint: number,
    signal: AbortSignal,
    reply?: RealtimeReply,
    dispatch?: import('../conversation.ts').TurnCaseInfo['dispatch'],
    lifetime = connection,
  ) {
    const input: Message = {
      id: turnId,
      clientMessageId: turnId,
      turnId,
      createdAt: Date.now(),
      role: 'user',
      text,
      caseInfo: { voiceRouting, ...(dispatch && { dispatch }) },
    }
    if (reply && 'stream' in reply)
      input.caseInfo!.orchestration = { reason: 'realtime_pending', at: input.createdAt }
    const answerId = randomUUID()
    function publish(content: string, stats?: { bytes: number; peakModelBytes: number; incremental: true }) {
      const latency = Math.round(performance.now() - endpoint)
      input.caseInfo = { ...input.caseInfo, latency }
      delete input.caseInfo.orchestration
      if (stats) input.caseInfo.modelQueuePeakBytes = stats.peakModelBytes
      session.updatedAt = Date.now()
      session.latencyMs = latency
      session.messages.push({
        id: answerId,
        turnId,
        createdAt: session.updatedAt,
        role: 'assistant',
        text: content,
        ...(voiceRouting.guidance?.status === 'applied' && { guided: true as const }),
        model: voiceRouting.provider + ' Realtime',
      })
      store.emit('response.generated', session.id, {
        turnId,
        messageId: answerId,
        durationMs: latency,
        ...stats,
      })
    }
    const inputIndex = session.messages.length
    store.commitSession(
      session,
      () => {
        session.messages.push(input)
        session.updatedAt = input.createdAt
        if (!reply) session.unread = (session.unread || 0) + 1
        store.emit(reply ? 'message.received' : 'message.user', session.id, { messageId: turnId, turnId })
        if (reply && !('stream' in reply)) publish(reply.text)
      },
      turnId,
    )
    if (!reply) return
    if (!('stream' in reply)) return flush({ id: answerId, reply })

    const { stream, lateTranscript } = reply
    let published = false
    const completion = stream.result
      .then((result) => {
        if (session.status === 'ended' || session.messages[inputIndex] !== input) return
        if (result.status === 'failed' && !signal.aborted) return failure('realtime', turnId)
        const interrupted = signal.aborted || session.status !== 'active'
        store.commitSession(
          session,
          () => {
            if (interrupted || result.status !== 'completed') {
              const draft = reply.partial?.()
              input.caseInfo = {
                ...(draft && { interruptedSpeech: draft }),
                ...input.caseInfo,
                interrupted: true,
                orchestration: { reason: 'realtime_cancelled', at: Date.now() },
              }
              store.emit('runtime.interrupted', session.id, { turnId, generation: true, incremental: true })
              return
            }
            publish(result.text, {
              bytes: result.bytes,
              peakModelBytes: stream.peakBytes(),
              incremental: true,
            })
          },
          turnId,
          undefined,
          [input],
        )
        // Advance the committed cursor without asking the workspace to synthesize again.
        if (!interrupted && result.status === 'completed') {
          published = true
          flush({ id: answerId })
        }
      })
      .catch(() => {
        if (!signal.aborted) failure('dispatch', turnId)
      })
    if (lateTranscript)
      void lateTranscript
        .then(async (transcript) => {
          if (!transcript && !published && !input.caseInfo?.interrupted) await completion
          if (lifetime?.aborted || (!transcript && !published && !input.caseInfo?.interrupted)) return
          fill(input, inputIndex, transcript, true)
        })
        .catch(() => {
          if (!signal.aborted) failure('dispatch', turnId)
        })
    playLive(turnId, reply)
    return completion
  }
}
