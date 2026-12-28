import { normalizeRecognition, type RecognitionEvidence } from '../recognition'
import type { Interruption, SpeechKind } from '../speech'
import type { VoiceEstimate, VoiceMethod } from '../workspaceContracts'
import { apiRoot } from './ui'

function readEstimate(value?: VoiceEstimate) {
  if (!value || !['rules', 'model', 'both'].includes(value.source)) return
  const labels = (items: unknown) => Array.isArray(items) && items.every((label) => typeof label === 'string')
  if (labels(value.labels) && value.labels.length && (value.missing === undefined || labels(value.missing)))
    return value
}

export type Capture = {
  partial: (value: string, speechId?: string, recognition?: RecognitionEvidence) => void
  final: (value: string, speechId?: string, recognition?: RecognitionEvidence) => void
  fail: (message: string) => void
  overlap: (active: boolean) => void
  decision?: (mode: Interruption['mode'], kind?: SpeechKind, outstanding?: boolean) => void
  estimate?: (value?: VoiceEstimate) => void
  realtime?: {
    method: Exclude<VoiceMethod, 'cascade'>
    early: boolean
    transcript: (text: string, speechId: string, final: boolean) => void
    play: (audio: string, id: string) => void
  }
  signal: AbortSignal
}

export async function rustCapture(
  context: AudioContext,
  stream: MediaStream,
  sessionId: string,
  callbacks: Capture,
) {
  const { signal, realtime } = callbacks
  await context.audioWorklet.addModule('/pcm-worklet.js')
  if (signal.aborted) return
  const url = new URL(
    apiRoot + '/voice/' + encodeURIComponent(sessionId) + '?rate=' + context.sampleRate,
    location.href,
  )
  url.searchParams.set('turns', '1')
  if (realtime) {
    url.searchParams.set('method', realtime.method)
    if (realtime.early) url.searchParams.set('early', '1')
  }
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(url)
  const source = context.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(context, 'servicecat-pcm', {
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: 'explicit',
  })
  const connected = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('语音引擎未响应，请检查本机语音服务')), 6000)
    // VAD starts arrive live, but ASR finals queue in capture order. Only
    // the last final (including an empty one) releases the acoustic hold.
    let openSegments = 0
    let ready = false
    // Match the server's current segment and eight queued utterances.
    const liveSpeech: string[] = []
    let expectedAudio: string | undefined
    ws.onmessage = (event) => {
      if (signal.aborted) return
      let data
      try {
        data = JSON.parse(event.data)
      } catch {
        return callbacks.fail('语音服务返回格式异常')
      }
      if (!data || typeof data.type !== 'string') return callbacks.fail('语音服务返回格式异常')
      if (data.type === 'error')
        return callbacks.fail(typeof data.text === 'string' ? data.text : '语音服务返回格式异常')
      if (data.type === 'ready') {
        // No microphone bytes leave the page until the requested route is acknowledged.
        if (
          ready ||
          (realtime
            ? data.method !== realtime.method || data.early !== realtime.early
            : (data.method !== undefined && data.method !== 'cascade') ||
              (data.early !== undefined && data.early !== false))
        )
          return callbacks.fail('语音模式未获确认，请重新连接')
        ready = true
        clearTimeout(timeout)
        resolve()
        return
      }
      if (!ready) return callbacks.fail('语音模式未获确认，请重新连接')
      // Realtime owns delivery on the server. Never send the same text to
      // /partial or /messages, even if the provider returns a late revision.
      if (realtime) {
        const { type, speechId } = data
        if (type === 'audio') {
          if (!expectedAudio || speechId !== expectedAudio) return
          expectedAudio = undefined
          if (
            typeof data.audio !== 'string' ||
            !data.audio.startsWith('data:audio/wav;base64,') ||
            typeof data.messageId !== 'string' ||
            !data.messageId
          )
            return callbacks.fail('语音服务返回格式异常')
          return realtime.play(data.audio, data.messageId)
        }
        if (type === 'start') {
          if (typeof speechId !== 'string' || !speechId) return callbacks.fail('语音服务返回格式异常')
          if (liveSpeech.length >= 9 || liveSpeech.includes(speechId))
            return callbacks.fail('语音服务返回格式异常')
          liveSpeech.push(speechId)
          if (data.mode === 'immediate') expectedAudio = undefined
          callbacks.estimate?.()
          if (data.mode) callbacks.decision?.(data.mode, data.kind)
          return callbacks.overlap(true)
        }
        if (!liveSpeech.length || (type !== 'partial' && type !== 'final')) return
        if (typeof data.text !== 'string') return callbacks.fail('语音服务返回格式异常')
        const final = type === 'final'
        if (final) {
          if (speechId !== liveSpeech[0]) return
          liveSpeech.shift()
          expectedAudio = undefined
          if (data.routed === 'native' && realtime.method === 'native') {
            if (data.mode !== 'immediate' || !liveSpeech.length) expectedAudio = speechId
          } else if (data.routed !== 'workspace' && data.text) return callbacks.fail('语音服务返回格式异常')
        } else if (speechId !== liveSpeech.at(-1)) return
        const outstanding = final && liveSpeech.length > 0
        if (data.mode) callbacks.decision?.(data.mode, data.kind, outstanding)
        if (!outstanding) callbacks.estimate?.(readEstimate(data.estimate))
        realtime.transcript(data.text, speechId, final)
        if (final && !outstanding) callbacks.overlap(false)
        return
      }
      if (data.type === 'start') openSegments++
      if (data.type === 'final' && openSegments) openSegments--
      if (data.mode) callbacks.decision?.(data.mode, data.kind, data.type === 'final' && openSegments > 0)
      switch (data.type) {
        case 'start':
          callbacks.estimate?.()
          callbacks.overlap(true)
          break
        case 'partial':
          callbacks.estimate?.(readEstimate(data.estimate))
          callbacks.partial(data.text, data.speechId, normalizeRecognition(data.text, data.recognition))
          break
        case 'final':
          callbacks.estimate?.(readEstimate(data.estimate))
          if (data.text)
            callbacks.final(data.text, data.speechId, normalizeRecognition(data.text, data.recognition))
          else callbacks.partial('', data.speechId)
          if (!openSegments) callbacks.overlap(false)
          break
      }
    }
    ws.onclose = () => {
      clearTimeout(timeout)
      if (!signal.aborted) callbacks.fail('实时语音服务已断开，请检查服务并重新开启麦克风')
      reject(new Error('实时语音连接失败'))
    }
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout)
        source.disconnect()
        node.disconnect()
        node.port.close()
        ws.close()
        resolve()
      },
      { once: true },
    )
  })
  await connected
  if (signal.aborted) return
  node.port.onmessage = ({ data }) => {
    if (ws.readyState !== WebSocket.OPEN) return
    if (ws.bufferedAmount > 256000) return callbacks.fail('网络传输积压，已暂停麦克风')
    ws.send(data)
  }
  source.connect(node)
}
