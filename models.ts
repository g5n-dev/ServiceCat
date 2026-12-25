export type TokenField = 'input' | 'output' | 'total'
export type TokenCounts = {
  input: number | null
  output: number | null
  total: number | null
  // Only estimated numbers carry this marker. A provider total can be
  // exact even when both parts are approximated using local token ratios.
  estimated?: TokenField[]
}

export const MINIMAX_TTS_MODELS = [
  'speech-2.8-turbo',
  'speech-2.8-hd',
  'speech-2.6-turbo',
  'speech-2.6-hd',
  'speech-02-turbo',
  'speech-02-hd',
  'speech-01-turbo',
  'speech-01-hd',
]
export const MINIMAX_ENDPOINTS = [
  'https://api.minimax.cn/v1',
  'https://api-bj.minimaxi.com/v1',
  'https://api.minimax.io/v1',
  'https://api-uw.minimax.io/v1',
]
export const MINIMAX_VOICE = 'Chinese (Mandarin)_Lyrical_Voice'
export const DASHSCOPE_ASR_MODEL = 'qwen-audio-3.0-asr-flash'

// Only metadata belongs in application state. Provider credentials stay in the server vault.
export interface ModelConfig {
  id: string
  name: string
  provider: 'openai' | 'ollama' | 'anthropic' | 'dashscope' | 'minimax'
  model: string
  kind: 'chat' | 'asr' | 'tts'
  baseUrl: string
  active: boolean
  hasKey: boolean
  timeoutMs: number
  maxTokens: number
  temperature?: number
  voice?: string
  stream: boolean
}
export type ModelDraft = Omit<ModelConfig, 'id' | 'hasKey' | 'active'> & {
  id?: string
  apiKey?: string
  clearKey?: boolean
  active?: boolean
}

// A model can only propose calls. The turn owner authorizes each proposal
// and supplies the bounded, approved result before the next request.
export type ModelTool = { name: string; description: string; parameters: Record<string, unknown> }
export type ModelToolCall = { id: string; name: string; arguments: Record<string, unknown> }
export type ModelToolResult = ModelToolCall & { content: string }

export type Generation = {
  text: string
  toolCalls?: ModelToolCall[]
  // Keep the numeric API for older callers. usage disambiguates unavailable
  // counters from zero, and retains totals reported separately by a provider.
  inputTokens: number
  outputTokens: number
  usage?: TokenCounts
  modelDurationMs?: number
}

export function tokenCount(n: unknown): number | null {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
}

export function tokenUsage(
  input: number | null,
  output: number | null,
  total: number | null = null,
): TokenCounts {
  const sum = input === null || output === null ? null : tokenCount(input + output)
  // Never infer either component from a total. Drop stale partial totals
  // smaller than counters received in later frames.
  return { input, output, total: total !== null && total >= (input ?? 0) + (output ?? 0) ? total : sum }
}

export function generationUsage(result: Generation): TokenCounts {
  return result.usage ?? tokenUsage(tokenCount(result.inputTokens), tokenCount(result.outputTokens))
}

export function generationFields(provider: ModelConfig['provider'], result: Generation) {
  const { input, output, total, estimated } = generationUsage(result)
  return {
    provider,
    inputTokens: input,
    outputTokens: output,
    ...(total !== null && { totalTokens: total }),
    ...(estimated?.length && { estimatedTokens: estimated }),
  }
}

export type Generate = (args: {
  modelId: string
  outputLimit?: number
  // Optional monotonic timestamp shared with the caller's first-token timer.
  startedAt?: number
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[]
  // Non-empty tools opt into a private decision pass with no token callbacks.
  // Omit tools to stream a final answer with the completed rounds as evidence.
  tools?: ModelTool[]
  toolRounds?: ModelToolResult[][]
  signal: AbortSignal
  // A provider may return one buffered JSON document even when streaming
  // was requested. Keep delivering its text, without treating it as a delta.
  onToken: (token: string, mode?: 'stream' | 'buffered') => void
  // Called when transport ends, before local token accounting. A successful
  // response is already usable even when the provider omits its counters.
  onGenerationEnd?: (response?: Generation) => void
  images?: string[]
  ollamaSchema?: Record<string, unknown>
}) => Promise<Generation>
