import type { VoiceReceipt } from './voiceReceipt.ts'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { highWater, realtimeStream, type RealtimeReader } from './realtimeStream.ts'
import { realtimeGate, type RealtimeGate } from './realtimeGate.ts'
import type { RealtimeInput } from './realtimeInput.ts'
import { interimTranscript } from './realtimePreview.ts'
import { appendPcm, pcm24Mime, pcmWave, pcmAppender } from './pcm.ts'

export type RealtimeProvider = 'openai' | 'dashscope'
export type { RealtimeGate, RealtimeGuidance } from './realtimeGate.ts'
export type RealtimeRedirect = { redirect: true; transcript: string }
type Submitted = (model: string, messages: number, voice?: string) => void
type Preview = { early: boolean; partial: (text: string) => void }
type Exchange = { role: 'user' | 'assistant'; text: string }
type Answer = { audio: Buffer; mime: string; text: string; transcript: string }
export type LiveReply = {
  stream: RealtimeReader
  mime: typeof pcm24Mime
  transcript: string
  lateTranscript?: Promise<string>
  partial?: () => string
}
export type RealtimeReply =
  | Answer
  | LiveReply
  | {
      parts: readonly Buffer[]
      bytes: number
      mime: typeof pcm24Mime
      text: string
      transcript: string
    }
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
function settings(provider: RealtimeProvider) {
  const prefix = provider === 'dashscope' ? 'SERVICECAT_DASHSCOPE_REALTIME_' : 'SERVICECAT_REALTIME_'
  const url = URL.parse(process.env[prefix + 'URL'] || '')
  const key = process.env[prefix + 'KEY']
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    !key ||
    !/^[!-~]{1,1024}$/.test(key) ||
    !(url.protocol === 'wss:' || (url.protocol === 'ws:' && loopback.has(url.hostname)))
  )
    return
  const model = url.searchParams.get('model')
  if (!model || !/^[a-zA-Z0-9_.-]{1,120}$/.test(model)) return
  return { url, model, key, voice: process.env[prefix + 'VOICE'] }
}
export function realtimeConfigured(provider: RealtimeProvider = 'openai') {
  return !!settings(provider)
}
const instructions =
  '你是电话客服。使用简短自然的口语回复。没听清时请对方重述，业务意图、订单号或地址有歧义时先追问，不替对方选择。任何业务操作均需交给服务流程处理，不得声称已查询、执行或确认操作。'
function session(provider: RealtimeProvider, model: string, voice?: string) {
  if (provider === 'dashscope') {
    const legacy = /^qwen3-omni-/.test(model)
    return {
      modalities: ['text', 'audio'],
      instructions,
      turn_detection: null,
      ...(voice && { voice }),
      input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
      ...(legacy
        ? { input_audio_format: 'pcm', output_audio_format: 'pcm' }
        : {
            audio: {
              input: { format: { type: 'pcm', sample_rate: 16000 } },
              output: { format: { type: 'pcm', sample_rate: 24000 } },
            },
          }),
    }
  }
  const format = { type: 'audio/pcm', rate: 24000 }
  return {
    type: 'realtime',
    instructions,
    output_modalities: ['audio'],
    audio: {
      input: { format, turn_detection: null, transcription: { model: 'gpt-4o-mini-transcribe' } },
      output: { format, voice: voice || 'marin' },
    },
  }
}

// A short-lived session isolates speculative responses, transcripts and cancellations
// by turn. Do not play the speculative stream before the arbiter chooses a winner.
export function realtimeTurn(
  wav: Buffer,
  signal: AbortSignal,
  provider?: RealtimeProvider,
  context?: Exchange[],
): Promise<Answer>
export function realtimeTurn(
  wav: Buffer | RealtimeInput,
  signal: AbortSignal,
  provider: RealtimeProvider,
  context: Exchange[],
  pcm24: boolean,
  submittedContext?: Submitted,
  incremental?: boolean | 'early',
): Promise<RealtimeReply>
export function realtimeTurn(
  wav: Buffer | RealtimeInput,
  signal: AbortSignal,
  provider: RealtimeProvider,
  context: Exchange[],
  pcm24: boolean,
  submittedContext: Submitted | undefined,
  incremental: boolean | 'early' | undefined,
  gate: RealtimeGate | undefined,
  receipt?: VoiceReceipt,
  preview?: Preview,
): Promise<RealtimeReply | RealtimeRedirect>
export async function realtimeTurn(
  wav: Buffer | RealtimeInput,
  signal: AbortSignal,
  provider: RealtimeProvider = 'openai',
  context: Exchange[] = [],
  pcm24 = false,
  submittedContext?: Submitted,
  incremental: boolean | 'early' = false,
  gate?: RealtimeGate,
  receipt?: VoiceReceipt,
  preview?: Preview,
): Promise<RealtimeReply | RealtimeRedirect> {
  signal.throwIfAborted()
  const cfg = settings(provider)
  if (
    !cfg ||
    (Buffer.isBuffer(wav) &&
      (wav.length <= 44 || wav.length % 2 || wav.length > 1024 * 1024 || wav.readUInt32LE(24) !== 16000))
  )
    throw Error('实时语音配置或输入无效')
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(cfg.url, {
      headers: { Authorization: 'Bearer ' + cfg.key },
      followRedirects: false,
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
    })
    const drafts = preview && interimTranscript(preview.partial, preview.early)
    let uploaded = false,
      submitted = false,
      requested = false
    let inputId: string | undefined
    let configured = false,
      transcriptionFailed = false,
      done = false,
      closed = false
    let text = '',
      transcript = '',
      bytes = 0,
      frames = 0
    const parts: Buffer[] = []
    let live: ReturnType<typeof realtimeStream> | undefined
    const route =
      gate &&
      realtimeGate(gate, instructions, {
        update: (instructions) => send('session.update', { session: { instructions } }),
        create: respond,
        discard() {
          parts.length = bytes = 0
          text = ''
          if (transcript) {
            close(true)
            resolve({ redirect: true, transcript })
          } else {
            // Keep only the socket for the final input. Discard all remaining
            // frames for this generation, including a delayed response.done.
            if (requested && !done) send('response.cancel')
            requested = false
          }
        },
      })
    let timeout = setTimeout(unavailable, 30000).unref()
    let late: ((text: string) => void) | undefined
    let draining = false
    let release: (() => void) | undefined
    function waitForTranscript() {
      if (release) return
      ws.resume()
      if (receipt) release = receipt.grace(() => close())
      else {
        const timer = setTimeout(() => close(), 2000).unref()
        release = () => clearTimeout(timer)
      }
    }
    function close(cancel = false) {
      if (closed) return
      closed = true
      if (!Buffer.isBuffer(wav)) wav.close()
      late?.(transcript)
      route?.close()
      release?.()
      receipt?.finish(transcript)
      clearTimeout(timeout)
      signal.removeEventListener('abort', fail)
      if (cancel && requested && !done && ws.readyState === WebSocket.OPEN) {
        // Do not block local stop on the model. Keep the socket only for a
        // bounded acknowledgement and ignore all remaining candidate data.
        const deadline = setTimeout(() => ws.terminate(), 250).unref()
        ws.once('close', () => clearTimeout(deadline))
        ws.on('message', (raw) => {
          try {
            const type = JSON.parse(String(raw)).type
            if (type === 'response.done' || type === 'response.cancelled' || type === 'error') ws.terminate()
          } catch {
            ws.terminate()
          }
        })
        ws.resume()
        send('response.cancel')
      } else ws.terminate()
    }
    // Stop output immediately, even if the input item has no final yet.
    // While draining, response events have no route back to the arbiter.
    function stop() {
      if (closed || draining) return
      live?.end({ status: 'cancelled' })
      reject(signal.reason ?? Error('Realtime response cancelled'))
      if (
        !receipt ||
        receipt.call.aborted ||
        !submitted ||
        transcript ||
        transcriptionFailed ||
        ws.readyState !== WebSocket.OPEN
      )
        return close(true)
      draining = true
      clearTimeout(timeout)
      route?.close()
      parts.length = 0
      if (requested && !done) send('response.cancel')
      ws.resume()
      waitForTranscript()
    }
    function fail() {
      if (closed) return
      if (signal.aborted) return stop()
      live?.end({ status: 'failed' })
      close()
      reject(Error('实时语音服务未返回有效回复'))
    }
    function unavailable() {
      if (draining) return close()
      if (!closed && transcript && !signal.aborted && route?.decline()) return
      fail()
    }
    function send(type: string, data: object = {}, written?: (error?: Error) => void) {
      ws.send(JSON.stringify({ type, event_id: 'event_' + randomUUID(), ...data }), written)
    }
    function respond() {
      if (closed || requested || !submitted) return
      requested = true
      send('response.create')
    }
    // Some compatible transports omit item IDs. Once supplied, the same
    // item must own the commit, any previews and the final transcript.
    function sameInput(id: unknown, required = false) {
      if (id == null) return !required || !inputId
      if (typeof id !== 'string' || !id || id.length > 256 || (inputId && inputId !== id)) return false
      inputId = id
      return true
    }
    signal.addEventListener('abort', fail, { once: true })
    ws.on('error', unavailable)
    ws.on('close', unavailable)
    ws.once('open', () => {
      if (!closed) send('session.update', { session: session(provider, cfg.model, cfg.voice) })
    })
    ws.on('message', (raw, binary) => {
      if (closed) return
      if (binary || ++frames > 4096) return draining ? close() : fail()
      try {
        const e = JSON.parse(String(raw))
        if (draining) {
          if (e.type === 'input_audio_buffer.committed' && !sameInput(e.item_id)) return close()
          if (e.type === 'conversation.item.input_audio_transcription.failed') return close()
          if (e.type !== 'conversation.item.input_audio_transcription.completed') return
          if (sameInput(e.item_id, true) && typeof e.transcript === 'string' && e.transcript.length <= 12000)
            transcript = e.transcript.trim()
          return close()
        }
        if (e.type === 'error' || (!requested && gate && e.type.startsWith('response.'))) {
          if (!route?.decline()) fail()
          return
        }
        if (e.type === 'conversation.item.input_audio_transcription.failed') {
          if (gate || !requested || incremental !== 'early' || !pcm24 || transcript) return fail()
          transcriptionFailed = true
          late?.('')
          if (done) close()
          return
        }
        if (configured && e.type === 'session.updated') return route?.updated(e.session?.instructions)
        if (e.type === 'session.updated' && !configured) {
          configured = true
          // A guest handshake may precede a full 60 s Rust utterance. Bound
          // the response separately once the audio has actually been sent.
          if (preview) {
            clearTimeout(timeout)
            timeout = setTimeout(unavailable, 65000).unref()
          }
          if (provider === 'openai')
            for (const { role, text } of context.slice(-6)) {
              send('conversation.item.create', {
                item: {
                  type: 'message',
                  role,
                  content: [
                    { type: role === 'user' ? 'input_text' : 'output_text', text: text.slice(0, 1200) },
                  ],
                },
              })
            }
          submittedContext?.(
            cfg.model,
            provider === 'openai' ? Math.min(context.length, 6) : 0,
            cfg.voice || (provider === 'openai' ? 'marin' : undefined),
          )
          const rate = provider === 'openai' ? 24000 : 16000
          function append(audio: string) {
            if (closed) return
            if (ws.bufferedAmount > 1024 * 1024) return fail()
            uploaded = true
            // A guest can submit all 60 seconds at the endpoint. Stop feeding
            // the encoder until this write drains, keeping the hard cap above.
            if (preview && !Buffer.isBuffer(wav) && ws.bufferedAmount >= 256 * 1024) {
              const resume = wav.pause()
              send('input_audio_buffer.append', { audio }, (error) => {
                if (closed) return
                if (error) return fail()
                resume()
              })
            } else send('input_audio_buffer.append', { audio })
          }
          function commit() {
            if (closed || submitted) return
            submitted = true
            clearTimeout(timeout)
            timeout = setTimeout(unavailable, 30000).unref()
            send('input_audio_buffer.commit')
            if (route) route.commit()
            else respond()
          }
          if (Buffer.isBuffer(wav)) {
            appendPcm(wav.subarray(44), rate, append)
            commit()
          } else {
            const encoder = pcmAppender(rate, append)
            wav.attach({
              push: encoder.push,
              finish: () => {
                encoder.finish()
                commit()
              },
            })
          }
          return
        }
        if (
          drafts &&
          (e.type === 'conversation.item.input_audio_transcription.delta' ||
            e.type === 'conversation.item.input_audio_transcription.text')
        ) {
          if (uploaded && !transcript) drafts.update(e, inputId)
          return
        }
        if (
          configured &&
          !transcript &&
          gate?.preview &&
          e.type === 'conversation.item.input_audio_transcription.delta'
        ) {
          if (!sameInput(e.item_id)) return fail()
          return route?.delta(e.delta)
        }
        if (!submitted) return
        switch (e.type) {
          case 'input_audio_buffer.committed':
            if ((gate || receipt) && !sameInput(e.item_id)) return fail()
            if (!transcript) drafts?.committed(inputId)
            break
          case 'conversation.item.input_audio_transcription.completed': {
            if (
              transcriptionFailed ||
              ((gate || receipt) && !sameInput(e.item_id, true)) ||
              typeof e.transcript !== 'string' ||
              e.transcript.length > 12000
            )
              return fail()
            const final = e.transcript.trim()
            if (!final || (transcript && transcript !== final)) return fail()
            if (transcript) return
            transcript = final
            receipt?.finish(final)
            route?.final(transcript)
            if (closed) return
            late?.(transcript)
            break
          }
          case 'response.output_audio.delta':
          case 'response.audio.delta': {
            if (
              done ||
              typeof e.delta !== 'string' ||
              !e.delta ||
              e.delta.length % 4 ||
              !/^[a-zA-Z0-9+/]+={0,2}$/.test(e.delta)
            )
              return fail()
            // Until we have an eligible transcript, pausing the socket
            // could also block the transcript. Reject excess speculation.
            if ((incremental && pcm24) || (gate && !transcript)) {
              const length =
                (e.delta.length / 4) * 3 - (e.delta.endsWith('==') ? 2 : e.delta.endsWith('=') ? 1 : 0)
              if (length > highWater || (!live && bytes + length > highWater)) {
                if (!route?.decline()) fail()
                return
              }
            }
            const data = Buffer.from(e.delta, 'base64')
            bytes += data.length
            if (bytes > 4 * 1024 * 1024) return fail()
            if (live) live.push(data)
            else parts.push(data)
            break
          }
          case 'response.output_audio_transcript.delta':
          case 'response.audio_transcript.delta':
            if (typeof e.delta !== 'string') return fail()
            text += e.delta
            break
          case 'response.output_audio_transcript.done':
          case 'response.audio_transcript.done':
            text = e.transcript.trim()
            break
          case 'response.done':
            done = true
            if (
              (e.response?.status && e.response.status !== 'completed') ||
              !text.trim() ||
              !bytes ||
              bytes % 2
            ) {
              if (!route?.decline()) fail()
              return
            }
            break
        }
        if (text.length > 12000) return fail()
        if (gate && !transcript) return
        if (incremental && pcm24 && !live && !done && (transcript || incremental === 'early') && bytes >= 2) {
          // Admission and playback are distinct. Even a ready stream stays
          // private until its transcript wins arbitration and the input commits.
          if (route && !route.admit()) return
          live = realtimeStream({
            pause: () => ws.pause(),
            resume: () => ws.resume(),
            cancel: stop,
          })
          for (const part of parts) live.push(part)
          parts.length = 0
          const lateTranscript = !transcript
            ? new Promise<string>((resolve) => {
                if (transcriptionFailed) resolve('')
                else late = resolve
              })
            : undefined
          resolve({
            stream: live.reader,
            mime: pcm24Mime,
            transcript,
            lateTranscript,
            partial: () => text.trim(),
          })
        }
        if (done && live) {
          live.end({ status: 'completed', bytes, text: text.trim() })
          // A delayed input transcript cannot hold up playEnd. Accept it only
          // on this turn's socket and close after a short bounded grace period.
          if (transcript || transcriptionFailed) close()
          else waitForTranscript()
          return
        }
        if (done && transcript) {
          if (route && !route.admit()) return
          // Keep speculative audio private until arbitration. Compatible SIM
          // clients can consume the existing parts without an extra WAV copy.
          if (pcm24) {
            close()
            resolve({ parts, bytes, mime: pcm24Mime, text: text.trim(), transcript })
            return
          }
          const audio = pcmWave(bytes, 24000)
          let offset = 44
          for (const part of parts) offset += part.copy(audio, offset)
          close()
          resolve({ audio, mime: 'audio/wav', text: text.trim(), transcript })
        }
      } catch {
        unavailable()
      }
    })
  })
}
