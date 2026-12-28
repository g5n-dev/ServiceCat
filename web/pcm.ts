import { normalizeRecognition, type RecognitionEvidence } from '../recognition'
import type { Interruption, SpeechKind } from '../speech'
import { apiRoot } from './ui'

export type Capture = {
  partial: (value: string, speechId?: string, recognition?: RecognitionEvidence) => void
  final: (value: string, speechId?: string, recognition?: RecognitionEvidence) => void
  fail: (message: string) => void
  overlap: (active: boolean) => void
  decision?: (mode: Interruption['mode'], kind?: SpeechKind, outstanding?: boolean) => void
  signal: AbortSignal
}

export async function rustCapture(
  context: AudioContext,
  stream: MediaStream,
  sessionId: string,
  callbacks: Capture,
) {
  const { signal } = callbacks
  await context.audioWorklet.addModule('/pcm-worklet.js')
  if (signal.aborted) return
  const url = new URL(
    apiRoot + '/voice/' + encodeURIComponent(sessionId) + '?rate=' + context.sampleRate,
    location.href,
  )
  url.searchParams.set('turns', '1')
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
    ws.onmessage = (event) => {
      if (signal.aborted) return
      const data = JSON.parse(event.data)
      if (data.type === 'start') openSegments++
      if (data.type === 'final' && openSegments) openSegments--
      if (data.mode) callbacks.decision?.(data.mode, data.kind, data.type === 'final' && openSegments > 0)
      switch (data.type) {
        case 'ready':
          clearTimeout(timeout)
          resolve()
          break
        case 'start':
          callbacks.overlap(true)
          break
        case 'partial':
          callbacks.partial(data.text, data.speechId, normalizeRecognition(data.text, data.recognition))
          break
        case 'final':
          if (data.text)
            callbacks.final(data.text, data.speechId, normalizeRecognition(data.text, data.recognition))
          else callbacks.partial('', data.speechId)
          if (!openSegments) callbacks.overlap(false)
          break
        case 'error':
          callbacks.fail(data.text)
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
