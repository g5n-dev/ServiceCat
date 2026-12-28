import { DASHSCOPE_ASR_MODEL, MINIMAX_ENDPOINTS, MINIMAX_TTS_MODELS, MINIMAX_VOICE, type ModelDraft } from '../models.ts'
import { useT } from './i18n'

export type Kind = ModelDraft['kind']
export type Service = Pick<ModelDraft, 'provider' | 'baseUrl' | 'model' | 'voice'> & {
  title: string
  stream?: boolean
}
export const labels = { asr: '语音识别', chat: '对话模型', tts: '语音合成' }

const bailian: Service = {
  title: '阿里云百炼',
  provider: 'openai',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model: 'qwen-plus',
}
const openAI: Service = {
  title: 'OpenAI',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
}
const anthropic: Service = {
  title: 'Anthropic',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  model: '',
}
const deepSeek: Service = {
  title: 'DeepSeek',
  provider: 'openai',
  baseUrl: 'https://api.deepseek.com/v1',
  model: '',
}
const ollama: Service = {
  title: 'Ollama',
  provider: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  model: 'qwen2.5:0.5b',
}
const localDistill: Service = {
  title: 'Qwen3.8 Distill',
  provider: 'openai',
  baseUrl: 'http://127.0.0.1:11436/v1',
  model: '',
}
const bailianAsr: Service = {
  title: '百炼语音识别',
  provider: 'dashscope',
  baseUrl: '',
  model: DASHSCOPE_ASR_MODEL,
  stream: false,
}
const localVoice: Service = {
  title: '本机 Rust 语音',
  provider: 'openai',
  baseUrl: 'http://127.0.0.1:4321/v1',
  model: 'whisper-base',
}
const miniMax: Service = {
  title: 'MiniMax 语音合成',
  provider: 'minimax',
  baseUrl: MINIMAX_ENDPOINTS[0],
  model: MINIMAX_TTS_MODELS[0],
  voice: MINIMAX_VOICE,
}
const openAiTts: Service = {
  title: 'OpenAI 语音合成',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'tts-1',
  voice: 'alloy',
}
const localTts: Service = {
  ...localVoice,
  title: '本机 Rust 语音',
  model: 'macos-say',
  voice: 'Tingting',
}
const custom: Service = { title: '自定义服务', provider: 'openai', baseUrl: '', model: '' }

// The purpose is already selected above the catalogue. Keep the full label
// in the editor, in saved names and for assistive technology.
export function providerName(service: Service) {
  return service.title
}

export const initialService = { chat: bailian, asr: localVoice, tts: localTts }

type Catalog = { cloud: Service[]; local: Service[]; custom: Service }

// Both entry points use the same per-purpose defaults. Providers not listed
// here have no matching backend transport in ServiceCat, so they are kept
// out of the catalogue instead of being shown as dead buttons.
export const presets: Record<Kind, Catalog> = {
  chat: {
    cloud: [bailian, openAI, anthropic, deepSeek],
    local: [ollama, localDistill],
    custom,
  },
  asr: {
    cloud: [bailianAsr],
    local: [localVoice],
    custom: { ...custom, model: 'whisper-1' },
  },
  tts: {
    cloud: [openAiTts, miniMax],
    local: [localTts],
    custom: { ...custom, model: 'tts-1' },
  },
}

export function template(service: Service, kind: Kind, tr: ReturnType<typeof useT>): ModelDraft {
  const { title, provider, model, baseUrl, stream = true, voice = 'alloy' } = service
  const local = presets[kind].local.includes(service)
  const isCustom = service === presets[kind].custom
  return {
    name: isCustom ? '' : tr(title) + (kind !== 'chat' && local ? ' ' + tr(labels[kind]) : ''),
    kind,
    provider,
    baseUrl,
    model,
    voice: local && kind === 'tts' ? 'Tingting' : voice,
    stream,
    timeoutMs: 45000,
    maxTokens: 1024,
  }
}
