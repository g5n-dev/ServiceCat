import type { VoiceReceipt } from './voiceReceipt.ts'
import type { Intent } from '../shared.ts'
import type { Transcription } from '../recognition.ts'
import type { CallContext, VoiceEvent } from './voiceContext.ts'
import { effectivePolicy } from './intent.ts'
import { voicePipeline } from './voicePipeline.ts'
import { Frame } from './voiceFrames.ts'
import { transcribeWithEvidence } from './model-transport.ts'

type Input = Buffer<ArrayBuffer> | (() => Buffer<ArrayBuffer>)

// A partial is optional, never queues behind finals and cannot be sent to
// an external ASR. Materialize its WAV only after the local pool admits it.
export function voiceRecognition(
  { d, plan, store, session, runtime, gateway, schedule }: CallContext,
  event: VoiceEvent,
) {
  async function read(
    input: Input,
    speechId: string,
    endpoint: number,
    signal: AbortSignal,
    selected?: (model: string) => void,
    receipt?: VoiceReceipt,
  ) {
    signal.throwIfAborted()
    const model = gateway.resolve('asr')
    const url = new URL(model.config.baseUrl)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    const early = typeof input === 'function'
    let result: Transcription = { text: '' }
    if (early && !local) return result
    selected?.(model.config.model)
    await schedule(local ? url.protocol + '//' + url.port : '', early, signal, async () => {
      const start = performance.now()
      const wav = early ? input() : input
      // Keep the turn signal for queue admission. Only a final ASR that
      // has actually started may briefly finish after output is stopped.
      const own = receipt && new AbortController()
      const reading = own && receipt ? AbortSignal.any([own.signal, receipt.call]) : signal
      let release: (() => void) | undefined
      const retire = () => {
        release = receipt?.grace(() => own?.abort())
      }
      signal.throwIfAborted()
      if (own) signal.addEventListener('abort', retire, { once: true })
      try {
        result = await transcribeWithEvidence(model, wav, 'audio/wav', reading)
        reading.throwIfAborted()
      } finally {
        signal.removeEventListener('abort', retire)
        release?.()
      }
      result.text = result.text.trim()
      if (result.text.length > 12000) throw Error('transcript too long')
      receipt?.finish(result.text)
      event(early ? 'asr.preview.completed' : 'asr.completed', {
        speechId,
        model: model.config.model,
        bytes: wav.length,
        queueMs: Math.round(start - endpoint),
        latencyMs: Math.round(performance.now() - start),
      })
    })
    return result
  }

  const ms = Number(process.env.SERVICECAT_SIM_PREVIEW_MS)
  const { primary, greetingCandidate } = plan
  const previewFrames =
    primary === 'cascade' && !greetingCandidate && Number.isInteger(ms) && ms >= 600 && ms <= 6000
      ? Math.ceil(ms / 20)
      : 0
  function preview(snapshot: () => Buffer<ArrayBuffer>, speechId: string, turn: AbortSignal) {
    if (!previewFrames || session.status !== 'active' || session.pendingReply || turn.aborted) return
    const allowed = () => effectivePolicy(store.state, session.agentId, session.brief).allowPredict
    if (!allowed()) return
    const pipeline = voicePipeline(d, store.state, session, turn, {})
    const own = new AbortController()
    const signal = AbortSignal.any([turn, own.signal])
    const last = session.messages.at(-1)
    const agent = session.agentId
    let draft: Intent | null = null
    void read(snapshot, speechId, performance.now(), signal)
      .then(({ text, recognition }) => {
        if (
          signal.aborted ||
          session.status !== 'active' ||
          session.pendingReply ||
          session.messages.at(-1) !== last ||
          session.agentId !== agent ||
          session.intents.at(-1)?.status === 'provisional' ||
          !allowed() ||
          !text ||
          text.length > 250
        )
          return
        pipeline.push(Frame.Preview)
        draft = runtime.partial(session.id, text, recognition)
      })
      .catch(() => {
        if (!signal.aborted) event('asr.preview.failed', { speechId })
      })
    return {
      pipeline,
      finish: () => own.abort(),
      close() {
        own.abort()
        if (
          draft &&
          draft.status === 'provisional' &&
          session.status === 'active' &&
          session.intents.at(-1) === draft
        )
          runtime.partial(session.id, '')
      },
    }
  }
  return { read, preview, previewFrames }
}
