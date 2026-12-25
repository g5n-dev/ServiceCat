import { voiceJournal } from './voiceJournal.ts'
import type { VoicePhrase } from './turnVoice.ts'
import { voiceEngines } from './voiceEngines.ts'
import type { CallContext, VoiceEvent } from './voiceContext.ts'
import { speechVerdict } from './voiceSignals.ts'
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
  const engines = voiceEngines(options, options.connection)
  const accept = simResponse({ connection: options.connection, session, store, failure, playLive, flush })
  async function recognize(...args: Parameters<typeof engines.run>) {
    const [, speechId, endpoint, signal, , record] = args
    const decide = speechVerdict(
      signal,
      (text) => speechDecision(store.state, session.agentId, text, false),
      discardReplies,
      () => resume(speechId),
    )
    let listening = true
    if (record)
      void record.result
        .then((text) => {
          if (listening && text && session.status === 'active') decide(text)
        })
        .catch(() => {
          if (!signal.aborted) failure('dispatch', speechId)
        })
    let choice: Awaited<ReturnType<typeof engines.run>>
    try {
      choice = await engines.run(...args)
    } finally {
      listening = false
    }
    const live = choice.output === 'native' && 'stream' in choice.reply ? choice.reply.stream : undefined
    let handedOff = false
    try {
      const { text } = choice
      if (signal.aborted || !['active', 'human'].includes(session.status)) return
      // A provider can finish in the same tick as a takeover. Never relabel
      // an unplayed realtime reply as a successful workspace recognition.
      if (session.status === 'human' && choice.output === 'native') return resume(speechId)
      const verdict = decide(text)
      if (!text && !live) return
      const human = session.status === 'human' || choice.output === 'operator'
      const engine = human ? 'cascade' : choice.engine
      const route = {
        engine,
        mode: d.engine,
        provider: engine === 'realtime' ? d.provider : 'workspace',
        reason: human ? 'human' : choice.reason,
      }
      if (human) {
        choice.routing.output = 'operator'
        for (const c of choice.routing.candidates) if (c.status === 'selected') c.status = 'transcribed'
        choice.routing.trigger = 'operator'
        choice.routing.playback = 'operator'
      }
      const voiceRouting = { ...route, ...choice.routing }
      const data = { turnId: speechId, speechId, ...route, routing: choice.routing }
      if (verdict && record) {
        store.appendEvents(session.id, [
          {
            type: 'voice.signal',
            data: {
              turnId: speechId,
              speechId,
              source: choice.input,
              ...verdict,
            },
          },
          { type: 'voice.arbitrated', data },
        ])
      } else event('voice.arbitrated', data)
      if (choice.reason === 'timeout' || choice.reason === 'unavailable') {
        event('voice.failed', {
          turnId: speechId,
          speechId,
          stage: 'realtime',
          engine: d.engine,
          primary: choice.routing.primary,
          provider: d.provider,
          reason: choice.reason,
        })
      }
      const decision = speechDecision(store.state, session.agentId, '', false)
      remember(speechId, endpoint)
      if (human || choice.output === 'native') {
        const reply = !human && choice.output === 'native' ? choice.reply : undefined
        const completion = accept(
          speechId,
          text,
          voiceRouting,
          endpoint,
          signal,
          reply,
          human ? undefined : choice.dispatch,
          record?.call,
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
    receipt: engines.receipt,
    interrupted: voiceJournal(session, store, failure).interrupted,
    open: engines.open,
    operator: engines.operator,
    preview: engines.preview,
    previewFrames: engines.previewFrames,
  })
}
