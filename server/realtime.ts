import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { appendPcm, pcm24Mime, pcmWave } from './pcm.ts'

export type RealtimeProvider = 'openai' | 'dashscope'
type Exchange = { role: 'user' | 'assistant'; text: string }
type Answer = { audio: Buffer; mime: string; text: string; transcript: string }
export type RealtimeReply =
  | Answer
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
  '你是电话客服。使用简短自然的口语回复，任何业务操作均需交给服务流程处理，不得声称已查询、执行或确认操作。'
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
  wav: Buffer,
  signal: AbortSignal,
  provider: RealtimeProvider,
  context: Exchange[],
  pcm24: boolean,
  submittedContext?: (model: string, messages: number) => void,
): Promise<RealtimeReply>
export async function realtimeTurn(
  wav: Buffer,
  signal: AbortSignal,
  provider: RealtimeProvider = 'openai',
  context: Exchange[] = [],
  pcm24 = false,
  submittedContext?: (model: string, messages: number) => void,
): Promise<RealtimeReply> {
  signal.throwIfAborted()
  const cfg = settings(provider)
  if (
    !cfg ||
    wav.length <= 44 ||
    wav.length % 2 ||
    wav.length > 1024 * 1024 ||
    wav.readUInt32LE(24) !== 16000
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
    let submitted = false,
      done = false,
      closed = false
    let text = '',
      transcript = '',
      bytes = 0,
      frames = 0
    const parts: Buffer[] = []
    const timeout = setTimeout(fail, 30000).unref()
    function close() {
      closed = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', fail)
      ws.terminate()
    }
    function fail() {
      if (closed) return
      close()
      reject(signal.aborted ? signal.reason : Error('实时语音服务未返回有效回复'))
    }
    function send(type: string, data: object = {}) {
      ws.send(JSON.stringify({ type, event_id: 'event_' + randomUUID(), ...data }))
    }
    signal.addEventListener('abort', fail, { once: true })
    ws.on('error', fail)
    ws.on('close', fail)
    ws.once('open', () => {
      if (!closed) send('session.update', { session: session(provider, cfg.model, cfg.voice) })
    })
    ws.on('message', (raw, binary) => {
      if (closed) return
      if (binary || ++frames > 4096) return fail()
      try {
        const e = JSON.parse(String(raw))
        if (e.type === 'error' || e.type === 'conversation.item.input_audio_transcription.failed')
          return fail()
        if (e.type === 'session.updated' && !submitted) {
          submitted = true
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
          submittedContext?.(cfg.model, provider === 'openai' ? Math.min(context.length, 6) : 0)
          appendPcm(wav.subarray(44), provider === 'openai' ? 24000 : 16000, (audio) =>
            send('input_audio_buffer.append', { audio }),
          )
          send('input_audio_buffer.commit')
          send('response.create')
          return
        }
        if (!submitted) return
        switch (e.type) {
          case 'conversation.item.input_audio_transcription.completed':
            transcript = e.transcript.trim()
            if (!transcript || transcript.length > 12000) return fail()
            break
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
            const data = Buffer.from(e.delta, 'base64')
            bytes += data.length
            if (bytes > 4 * 1024 * 1024) return fail()
            parts.push(data)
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
            if (e.response?.status && e.response.status !== 'completed') return fail()
            done = true
            if (!text.trim() || !bytes || bytes % 2) return fail()
            break
        }
        if (text.length > 12000) return fail()
        if (done && transcript) {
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
        fail()
      }
    })
  })
}
