import { MINIMAX_TTS_MODELS, MINIMAX_ENDPOINTS, type ModelConfig } from '../models.ts'
import { ModelError } from './modelError.ts'

export function checkMiniMax({ config, key }: { config: ModelConfig; key: string }) {
  if (config.kind !== 'tts' || !MINIMAX_TTS_MODELS.includes(config.model))
    throw new ModelError('请为 MiniMax 选择支持的语音合成模型')
  const url = URL.parse(config.baseUrl)
  const local =
    url &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    ['http:', 'https:'].includes(url.protocol) &&
    config.baseUrl === url.origin + '/v1'
  if (!local && !MINIMAX_ENDPOINTS.includes(config.baseUrl))
    throw new ModelError('请使用 MiniMax 官方服务地址，地址须以 /v1 结尾')
  if (!key) throw new ModelError('请填写 MiniMax API Key')
  if (!config.voice?.trim()) throw new ModelError('请填写 MiniMax 音色 ID')
}

export function miniMaxRequest(config: ModelConfig, text: string) {
  return {
    model: config.model,
    text,
    stream: true,
    stream_options: { exclude_aggregated_audio: true },
    output_format: 'hex',
    voice_setting: { voice_id: config.voice },
    audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
  }
}

// Keep the provider envelope out of traces, including upstream error messages.
// Status 2 normally carries no audio when aggregation is disabled. Some routes
// still send the complete clip at the end. Forward it only for single responses.
export async function miniMaxAudio(
  events: AsyncIterable<unknown>,
  signal: AbortSignal,
  write: (chunk: Uint8Array, mime: string, signal: AbortSignal) => void | Promise<void>,
  limit: number,
) {
  let bytes = 0
  const mime = 'audio/mpeg'
  for await (const event of events) {
    signal.throwIfAborted()
    const frame = event as {
      base_resp?: { status_code?: unknown }
      data?: { status?: unknown; audio?: unknown }
    } | null
    if (frame?.base_resp?.status_code !== 0)
      throw new ModelError('MiniMax 语音合成失败，请检查模型、音色、密钥和额度', 502)
    const status = frame.data?.status
    if (status !== 1 && status !== 2) throw new ModelError('MiniMax 音频帧无效', 502)
    if (status === 1 || !bytes) {
      const hex = frame.data?.audio
      if (typeof hex !== 'string' || !hex.length || hex.length % 2 || !/^[a-fA-F0-9]+$/.test(hex))
        throw new ModelError('MiniMax 音频帧无效', 502)
      bytes += hex.length / 2
      if (bytes > limit) throw new ModelError('模型响应帧过长', 502)
      await write(Buffer.from(hex, 'hex'), mime, signal)
    }
    if (status === 2) return { bytes, mime }
  }
  throw new ModelError('MiniMax 音频流意外中断', 502)
}
