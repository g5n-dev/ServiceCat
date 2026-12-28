export type TokenField = 'input' | 'output' | 'total'
export type TokenCounts = {
  input: number | null
  output: number | null
  total: number | null
  // Only estimated numbers carry this marker. A provider total can be
  // exact even when both parts are approximated using local token ratios.
  estimated?: TokenField[]
}

export const DASHSCOPE_ASR_MODEL = 'qwen-audio-3.0-asr-flash'

// Only metadata belongs in application state. Provider credentials stay in the server vault.
export interface ModelConfig {
  id: string
  name: string
  provider: 'openai' | 'ollama' | 'anthropic' | 'dashscope' | 'vertex'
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
  // Operator-declared vision capability. Undefined/false means text-only:
  // image data URLs are stripped before the request leaves this service.
  // This is a transport capability flag only; it does not imply zero
  // retention, training opt-out or any other vendor data-handling promise.
  vision?: boolean
}
export type ModelDraft = Omit<ModelConfig, 'id' | 'hasKey' | 'active'> & {
  id?: string
  apiKey?: string
  clearKey?: boolean
  active?: boolean
}

/** τ² leaderboard deployment role for a bound entry. */
export type MatrixBindingRole = 'agent' | 'simulator'

/**
 * Persisted operator deployment mapping for a τ² leaderboard entry.
 *
 * This links an official reference entry to a locally saved ModelConfig. The
 * official reference scores stay in the matrix JSON; the binding only records
 * what the operator deployed locally (provider family, model ID, base URL,
 * role). A missing official API ID must be filled by the operator; it is
 * never guessed from the display name.
 */
export interface MatrixBinding {
  dirId: string
  /** Official display name, kept for audit readability. */
  displayName: string | null
  /** Adapter family label (anthropic/openai/vertex/qwen/zhipu). */
  family: string
  /** Saved ModelConfig id this binding drives in the runtime. */
  modelId: string
  model: string
  baseUrl: string
  role: MatrixBindingRole
  /** Operator supplied an API key (key itself stays in the vault). */
  hasKey: boolean
  savedAt: number
}

/** Adapter family → local transport provider. Vertex rides the native Gemini REST transport; Qwen/Zhipu ride the OpenAI-compatible body shape. */
export const FAMILY_TO_PROVIDER: Record<string, ModelConfig['provider']> = {
  anthropic: 'anthropic',
  openai: 'openai',
  vertex: 'vertex',
  qwen: 'openai',
  zhipu: 'openai',
}

export function providerForFamily(family: string): ModelConfig['provider'] {
  return FAMILY_TO_PROVIDER[family] ?? 'openai'
}

export type Generation = {
  text: string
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
  signal: AbortSignal
  // A provider may return one buffered JSON document even when streaming
  // was requested. Keep delivering its text, without treating it as a delta.
  onToken: (token: string, mode?: 'stream' | 'buffered') => void
  images?: string[]
  ollamaSchema?: Record<string, unknown>
}) => Promise<Generation>
