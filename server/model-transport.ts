import {
  DASHSCOPE_ASR_MODEL,
  tokenUsage,
  tokenCount,
  type Generate,
  type Generation,
  type ModelConfig,
} from '../models.ts'

import { normalizeRecognition, type Transcription } from '../recognition.ts'
import { ModelError } from './modelError.ts'
import { modelTools } from './modelTools.ts'
import { checkMiniMax, miniMaxAudio, miniMaxRequest } from './minimax.ts'
export { ModelError }

export interface Connection {
  config: ModelConfig
  key: string
}

export function checkDashScope({ config, key }: Connection) {
  if (config.kind !== 'asr' || config.model !== DASHSCOPE_ASR_MODEL)
    throw new ModelError('百炼语音识别仅支持 ' + DASHSCOPE_ASR_MODEL)
  const url = URL.parse(config.baseUrl)
  const official =
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com\/api\/v1$/
  const loopback =
    url &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    ['http:', 'https:'].includes(url.protocol) &&
    config.baseUrl === url.origin + '/api/v1'
  if (!loopback && !official.test(config.baseUrl))
    throw new ModelError('请填写北京或新加坡地域的百炼工作空间地址，地址须以 /api/v1 结尾')
  if (!key) throw new ModelError('请填写百炼标准 API Key')
  if (key.startsWith('sk-sp-'))
    throw new ModelError('个人 Token Plan 请在运营助手中使用，后台调用请填写百炼标准 API Key')
}

function requestHeaders({ config, key }: Connection): Record<string, string> {
  if (config.provider === 'anthropic') {
    return { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }
  }
  return key ? { Authorization: `Bearer ${key}` } : {}
}

type ModelResponse = {
  headers: Headers
  body: AsyncIterable<Uint8Array>
  signal: AbortSignal
  waitForConsumer: (write: () => void | Promise<void>) => Promise<void>
}

// Bind the reader itself to the request deadline. After headers arrive,
// aborting fetch alone may leave a locked body waiting for the next frame.
async function* responseBytes(body: Response['body'], signal: AbortSignal) {
  if (!body) throw new ModelError('模型服务没有返回内容', 502, 'empty')
  const reader = body.getReader()
  let finished = false
  const stop = () => {
    if (finished) return
    finished = true
    // Reader cancellation resolves pending reads synchronously. A vendor's
    // own cleanup promise must not extend the caller's deadline.
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) {
        finished = true
        return
      }
      yield chunk.value
    }
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    reader.releaseLock()
  }
}

// Keep vendor error bodies out of traces and clients. Some proxies echo request headers.
async function request<T>(
  connection: Connection,
  path: string,
  body: object | null,
  signal: AbortSignal,
  read: (response: ModelResponse) => Promise<T>,
): Promise<T> {
  const headers = requestHeaders(connection)
  const multipart = body instanceof FormData
  if (body && !multipart) headers['Content-Type'] = 'application/json'
  // Keep cancellation live until the entire response (including streaming frames) is consumed.
  signal.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const expire = () => controller.abort()
  let expiresAt = performance.now() + connection.config.timeoutMs
  let timer = setTimeout(expire, connection.config.timeoutMs).unref()

  // Only a flow-controlled sink has its own stall watchdog. Preserve the
  // cumulative provider budget across fragments, even on a very slow link.
  async function waitForConsumer(write: () => void | Promise<void>) {
    const remaining = expiresAt - performance.now()
    if (remaining <= 0) expire()
    controller.signal.throwIfAborted()
    clearTimeout(timer)
    let interrupt: (reason: unknown) => void
    const stop = () => interrupt(controller.signal.reason)
    try {
      await new Promise<void>((resolve, reject) => {
        interrupt = reject
        controller.signal.addEventListener('abort', stop, { once: true })
        Promise.resolve(write()).then(resolve, reject)
      })
    } finally {
      controller.signal.removeEventListener('abort', stop)
    }
    controller.signal.throwIfAborted()
    expiresAt = performance.now() + remaining
    timer = setTimeout(expire, Math.ceil(remaining)).unref()
  }
  try {
    const response = await fetch(connection.config.baseUrl + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers,
      signal: controller.signal,
      body: body ? (multipart ? body : JSON.stringify(body)) : undefined,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const reasons: Record<number, string> = {
        400:
          connection.config.provider === 'dashscope'
            ? '请检查录音格式、内容和时长，音频不能超过 5 分钟'
            : '模型或参数不受支持，请检查模型 ID、温度和输出上限',
        401: '密钥无效或缺失',
        403: '没有模型访问权限',
        404: '请检查服务地址、模型 ID 和协议',
        413: '输入过大',
        429: '调用超过限额，请稍后重试',
      }
      throw new ModelError(
        `模型服务返回 HTTP ${response.status} · ${reasons[response.status] || '上游请求失败'}`,
        502,
      )
    }
    const result = await read({
      headers: response.headers,
      waitForConsumer,
      signal: controller.signal,
      body: responseBytes(response.body, controller.signal),
    })
    controller.signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (controller.signal.aborted)
      throw new ModelError('模型请求超时，请检查服务状态或增加超时时间', 504, 'timeout')
    // A header check can fail before the body has a reader (e.g. HTML instead of TTS).
    // Stop the producer before removing the deadline and the caller's abort listener.
    controller.abort()
    if (error instanceof ModelError) throw error
    if (
      error instanceof SyntaxError ||
      (error instanceof TypeError && 'code' in error && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
    )
      throw new ModelError('响应格式无效，请检查模型协议与服务地址', 502)
    throw new ModelError('连接模型服务失败，请检查地址和网络', 502)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

// Enforce the limit on decoded bytes as well as any declared length. Proxies may
// compress the body or stream it without sending Content-Length.
async function consumeBody(
  response: ModelResponse,
  limit: number,
  write: (data: Uint8Array) => void | Promise<void>,
) {
  if (Number(response.headers.get('content-length')) > limit) throw new ModelError('模型响应帧过长', 502)
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new ModelError('模型响应帧过长', 502)
    if (chunk.byteLength) await write(chunk)
  }
  return size
}

async function readBody(response: ModelResponse, limit: number) {
  const chunks: Uint8Array[] = []
  const size = await consumeBody(response, limit, (chunk) => {
    chunks.push(chunk)
  })
  return Buffer.concat(chunks, size)
}

async function readJson(response: ModelResponse) {
  const body = await readBody(response, 8 * 1024 * 1024)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
}

export function discover(connection: Connection, signal: AbortSignal) {
  if (connection.config.provider === 'dashscope')
    throw new ModelError('百炼语音识别使用固定模型，不支持获取模型列表')
  if (connection.config.provider === 'minimax') throw new ModelError('请从预设中选择 MiniMax 语音模型')
  if (connection.config.provider === 'vertex')
    throw new ModelError('Vertex Gemini 使用固定模型 ID，不支持获取模型列表', 400)
  const local = connection.config.provider === 'ollama'
  return request(connection, local ? '/api/tags' : '/models', null, signal, async (response) => {
    const result = await readJson(response)
    const items: unknown = local ? result?.models : result?.data
    if (!Array.isArray(items)) throw new ModelError('服务未提供模型列表，请手动输入模型 ID', 502)
    const ids: string[] = items
      .map((item) => (local ? item?.name : item?.id))
      .filter((id) => typeof id === 'string' && id.length && id.length <= 200)
    return [...new Set(ids)].slice(0, 2000).sort()
  })
}

/**
 * Strip the `vertex_ai/` family prefix from a stored model ID. The official
 * τ² matrix keeps the full `vertex_ai/gemini-3-...` identifier for audit; the
 * native Vertex REST path only carries the bare model name.
 */
export function vertexModelId(model: string): string {
  return model.startsWith('vertex_ai/') ? model.slice('vertex_ai/'.length) : model
}

function imageParts(images: string[]) {
  return images.map((url) => {
    const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,([a-zA-Z0-9+/]+=*)$/.exec(url)
    if (!match) throw new ModelError('图片格式仅支持 JPEG、PNG、WebP 与 GIF')
    return { media_type: match[1], data: match[2], url }
  })
}

type Input = Omit<Parameters<Generate>[0], 'modelId'>

function chatRequest(config: ModelConfig, { messages, images = [], ollamaSchema, outputLimit }: Input) {
  const { provider, model, stream, temperature } = config
  const maxTokens = Math.min(config.maxTokens, outputLimit ?? config.maxTokens)
  const lastUser = messages.findLastIndex((m) => m.role === 'user')
  // Last line of defense: only a model the operator declared vision-capable
  // may receive image data URLs. The runtime already gates attachments; a
  // text-only request body must never be assembled here either.
  const pictures = config.vision === true ? imageParts(images) : []
  const multimodal = (index: number) => index === lastUser && pictures.length
  if (provider === 'ollama')
    return {
      path: '/api/chat',
      body: {
        model,
        stream,
        ...(ollamaSchema && { format: ollamaSchema }),
        options: { num_predict: maxTokens, temperature: ollamaSchema ? 0 : temperature },
        messages: messages.map((m, index) =>
          multimodal(index) ? { ...m, images: pictures.map((image) => image.data) } : m,
        ),
      },
    }
  if (provider === 'anthropic')
    return {
      path: '/messages',
      body: {
        model,
        stream,
        max_tokens: maxTokens,
        temperature,
        system: messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n'),
        messages: messages.flatMap(({ role, content }, index) =>
          role === 'system'
            ? []
            : [
                {
                  role,
                  content: multimodal(index)
                    ? [
                        ...pictures.map(({ media_type, data }) => ({
                          type: 'image',
                          source: { type: 'base64', media_type, data },
                        })),
                        { type: 'text', text: content },
                      ]
                    : content,
                },
              ],
        ),
      },
    }
  if (provider === 'vertex') {
    const clean = vertexModelId(model)
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n')
    const contents = messages.flatMap(({ role, content }, index) => {
      if (role === 'system') return []
      const parts: Array<Record<string, unknown>> = [{ text: content }]
      if (multimodal(index))
        for (const { media_type, data } of pictures)
          parts.push({ inlineData: { mimeType: media_type, data } })
      return [{ role: role === 'assistant' ? 'model' : 'user', parts }]
    })
    const generationConfig: Record<string, unknown> = { maxOutputTokens: maxTokens }
    if (temperature !== undefined) generationConfig.temperature = temperature
    return {
      path: `/publishers/google/models/${clean}${stream ? ':streamGenerateContent?alt=sse' : ':generateContent'}`,
      body: {
        ...(system && { systemInstruction: { parts: [{ text: system }] } }),
        contents,
        generationConfig,
      },
    }
  }
  const native = new URL(config.baseUrl).hostname === 'api.openai.com'
  return {
    path: '/chat/completions',
    body: {
      model,
      stream,
      temperature,
      ...(stream && { stream_options: { include_usage: true } }),
      [native ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
      messages: messages.map(({ role, content }, index) => ({
        role,
        content: multimodal(index)
          ? [
              { type: 'text', text: content },
              ...pictures.map(({ url }) => ({ type: 'image_url', image_url: { url } })),
            ]
          : content,
      })),
    },
  }
}

const streamEnd = Symbol('stream end')
const frameLimit = 2_000_000

// SSE frames and native Ollama NDJSON can split a UTF-8 character or CRLF
// across TCP chunks. Scan each chunk once, retaining only the unfinished line.
async function* frames(response: ModelResponse, ndjson: boolean) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = '',
    multiline = '',
    skipLF = false
  function lineValue(raw: string): unknown {
    const line = raw.trim()
    if (!line) {
      if (!multiline) return
      const value = JSON.parse(multiline)
      multiline = ''
      return value
    }
    if (/^event:\s*error$/i.test(line)) throw new ModelError('模型生成失败，请检查模型与额度', 502)
    const data = line.startsWith('data:')
    if (!data && !ndjson && !line.startsWith('{') && line !== '[DONE]') return
    const value = data ? line.slice(5).trim() : line
    if (multiline) {
      if (!data) throw new SyntaxError()
      if (multiline.length + value.length + 1 > frameLimit) throw new ModelError('模型响应帧过长', 502)
      multiline += '\n' + value
      return
    }
    if (!value) return
    if (value === '[DONE]') return streamEnd
    // Some compatible servers separate complete events with a single LF.
    // Dispatch them immediately. Join an incomplete SSE object only when
    // its blank event separator arrives, avoiding repeated partial parses.
    try {
      return JSON.parse(value)
    } catch (error) {
      if (!data || !value.startsWith('{')) throw error
      multiline = value
    }
  }
  for await (const bytes of response.body) {
    const text = decoder.decode(bytes, { stream: true })
    if (!text) continue
    let start = skipLF && text[0] === '\n' ? 1 : 0
    skipLF = text.endsWith('\r')
    const delimiter = /\r\n?|\n/g
    delimiter.lastIndex = start
    let match
    while ((match = delimiter.exec(text))) {
      if (pending.length + match.index - start > frameLimit) throw new ModelError('模型响应帧过长', 502)
      const value = lineValue(pending + text.slice(start, match.index))
      pending = ''
      start = delimiter.lastIndex
      if (value !== undefined) yield value
    }
    pending += text.slice(start)
    if (pending.length > frameLimit) throw new ModelError('模型响应帧过长', 502)
  }
  const last = lineValue(pending + decoder.decode())
  if (last !== undefined) yield last
  if (multiline) yield JSON.parse(multiline)
}

export async function chat(connection: Connection, input: Input) {
  const { config } = connection
  const { path, body } = chatRequest(config, input)
  if (input.tools?.length && input.ollamaSchema) throw new ModelError('工具决策不能同时指定结构化文本格式')
  let exchange: ReturnType<typeof modelTools>
  if (input.tools?.length || input.toolRounds?.length) {
    if (!body.messages) throw new ModelError('工具协议不支持或超出调用上限')
    exchange = modelTools(config.provider, body, input.tools ?? [], input.toolRounds ?? [])
  }
  return request(connection, path, body, input.signal, async (response) => {
    const output: Generation = { text: '', inputTokens: 0, outputTokens: 0 }
    let prompt: number | null = null,
      completion: number | null = null,
      total: number | null = null,
      cacheRead = 0,
      cacheWrite = 0
    let complete = false
    const add = (part: unknown, incremental = false) => {
      if (part == null || part === '') return
      if (typeof part !== 'string') throw new SyntaxError()
      input.signal.throwIfAborted()
      if (output.text.length + part.length > 500_000) throw new ModelError('回复超出长度限制', 502)
      output.text += part
      // A provider can emit a preamble before its first tool frame. Never
      // send a planning draft to the customer's stream or a voice callback.
      if (!exchange) input.onToken(part, incremental ? 'stream' : 'buffered')
    }
    const parse = (frame: any, streamed: boolean) => {
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new SyntaxError()
      if (frame?.error || frame?.type === 'error') throw new ModelError('模型生成失败，请检查模型与额度', 502)
      // A transport can finish normally while the provider explicitly reports
      // a truncated answer. Reject it before publishing text from this frame.
      const reason =
        config.provider === 'ollama'
          ? frame.done_reason
          : config.provider === 'anthropic'
            ? (frame.delta?.stop_reason ?? frame.stop_reason)
            : frame.choices?.[0]?.finish_reason
      if (reason === 'length' || reason === 'max_tokens' || reason === 'model_context_window_exceeded')
        throw new ModelError('回复超出长度限制', 502)
      const choice = frame.choices?.[0]
      const message = choice?.message ?? frame.message
      if (reason === 'content_filter' || reason === 'refusal' || choice?.delta?.refusal || message?.refusal)
        throw new ModelError('模型回复被内容过滤器拦截', 502)
      // Legacy function_call carries no unique id. Results from an earlier
      // round do not, on their own, authorize any further proposals.
      if (
        reason === 'function_call' ||
        choice?.delta?.function_call ||
        message?.function_call ||
        (!exchange &&
          (reason === 'tool_calls' ||
            reason === 'tool_use' ||
            choice?.delta?.tool_calls?.length ||
            message?.tool_calls?.length ||
            frame.content_block?.type === 'tool_use' ||
            frame.delta?.type === 'input_json_delta' ||
            (Array.isArray(frame.content) &&
              frame.content.some((block: { type?: string }) => block?.type === 'tool_use'))))
      )
        throw new ModelError('模型返回了未请求的工具调用', 502)
      exchange?.read(frame, reason)
      const usage = frame?.usage ?? frame?.message?.usage
      // Providers send cumulative snapshots. A later count (including an
      // explicit zero) replaces the previous one; missing fields don't.
      total = tokenCount(usage?.total_tokens) ?? total
      if (config.provider === 'ollama') {
        // Ollama also accepts JSON responses on its NDJSON path. A single
        // completed message gives no independent first-token measurement.
        add(frame?.message?.content, streamed && frame.done !== true)
        prompt = tokenCount(frame?.prompt_eval_count) ?? prompt
        completion = tokenCount(frame?.eval_count) ?? completion
        total = tokenCount(frame?.total_tokens) ?? total
        if (frame?.done === true) complete = true
      } else if (config.provider === 'anthropic') {
        if (frame?.delta?.type === 'text_delta') add(frame.delta.text, streamed)
        if (Array.isArray(frame?.content)) {
          for (const block of frame.content) if (block?.type === 'text') add(block.text)
          complete = true
        }
        if (frame?.type === 'message_stop') complete = true
        prompt = tokenCount(usage?.input_tokens) ?? prompt
        completion = tokenCount(usage?.output_tokens) ?? completion
        // Anthropic reports cache reads and writes separately from input_tokens.
        cacheRead = tokenCount(usage?.cache_read_input_tokens) ?? cacheRead
        cacheWrite = tokenCount(usage?.cache_creation_input_tokens) ?? cacheWrite
      } else if (config.provider === 'vertex') {
        const candidate = frame?.candidates?.[0]
        const reason: unknown = candidate?.finishReason
        if (reason === 'FINISH_REASON_MAX_TOKENS' || reason === 'MAX_TOKENS')
          throw new ModelError('回复超出长度限制', 502)
        // Only a natural stop is a successful answer. Safety, recitation and
        // other abnormal finishes may still contain partial non-empty text;
        // publishing those as valid would contaminate evaluation scores.
        if (reason && reason !== 'STOP' && reason !== 'FINISH_REASON_STOP')
          throw new ModelError('模型未正常完成，请检查内容策略或重试', 502)
        const parts: unknown = candidate?.content?.parts
        if (Array.isArray(parts) && parts.some((part) => part?.functionCall))
          throw new ModelError('模型返回了未请求的工具调用', 502)
        const text = Array.isArray(parts)
          ? parts.map((part) => (part?.thought ? '' : (part?.text ?? ''))).join('')
          : ''
        add(text, streamed)
        const usage = frame?.usageMetadata
        prompt = tokenCount(usage?.promptTokenCount) ?? prompt
        completion = tokenCount(usage?.candidatesTokenCount) ?? completion
        total = tokenCount(usage?.totalTokenCount) ?? total
        if (reason) complete = true
      } else {
        const delta = choice?.delta?.content
        add(delta ?? choice?.message?.content, streamed && delta != null)
        prompt = tokenCount(usage?.prompt_tokens) ?? tokenCount(usage?.input_tokens) ?? prompt
        completion = tokenCount(usage?.completion_tokens) ?? tokenCount(usage?.output_tokens) ?? completion
        if (choice?.message || choice?.finish_reason) complete = true
      }
    }
    const mime = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (!config.stream || (mime.includes('application/json') && config.provider !== 'ollama')) {
      parse(await readJson(response), false)
      // A buffered document is a complete response even when the vendor omits finishReason.
      complete = true
    } else {
      for await (const frame of frames(response, config.provider === 'ollama' || mime.includes('ndjson'))) {
        input.signal.throwIfAborted()
        if (frame === streamEnd && config.provider === 'openai') {
          complete = true
          break
        }
        parse(frame, true)
        // Vertex may send usageMetadata in a chunk after the finishReason one; keep
        // reading the SSE stream until the body closes instead of cutting early.
        if (complete && config.provider !== 'openai' && config.provider !== 'vertex') break
      }
    }
    if (!complete) throw new ModelError('模型响应意外中断，请重试', 502)
    const calls = exchange?.finish()
    if (calls) {
      output.toolCalls = calls
      output.text = ''
    } else if (!output.text.trim())
      throw new ModelError('模型未返回文本，请检查输出上限和模型类型', 502, 'empty')
    const inputCount = prompt === null ? null : tokenCount(prompt + cacheRead + cacheWrite)
    output.inputTokens = inputCount ?? 0
    output.outputTokens = completion ?? 0
    if (inputCount === null || completion === null || total !== null || (!inputCount && !completion)) {
      output.usage = tokenUsage(inputCount, completion, total)
    }
    return output
  })
}

// WAV chunks can contain metadata before the samples. Only derive duration for
// uncompressed audio with an explicit sample rate and block alignment.
function checkWavDuration(audio: Uint8Array<ArrayBuffer>) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') return
  let bytesPerSecond = 0
  let samples = 0
  for (let offset = 12; offset + 8 <= data.length;) {
    const chunk = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    offset += 8
    if (offset + size > data.length) return
    if (chunk === 'fmt ' && size >= 16 && [1, 3].includes(data.readUInt16LE(offset))) {
      bytesPerSecond = data.readUInt32LE(offset + 4) * data.readUInt16LE(offset + 12)
    } else if (chunk === 'data') samples += size
    offset += size + (size % 2)
  }
  if (bytesPerSecond && samples > bytesPerSecond * 300)
    throw new ModelError('百炼语音识别每段录音不能超过 5 分钟')
}

function transcription(result: { text: string }): Transcription {
  const recognition = normalizeRecognition(result.text, result)
  return recognition ? { text: result.text, recognition } : { text: result.text }
}

function dashScopeASR(
  connection: Connection,
  audio: Uint8Array<ArrayBuffer>,
  format: string,
  signal: AbortSignal,
) {
  checkDashScope(connection)
  if (!audio.byteLength || audio.byteLength > 10 * 1024 * 1024) throw new ModelError('录音为空或超过 10 MB')
  if (format === 'wav') checkWavDuration(audio)
  const data =
    'data:audio/' +
    format +
    ';base64,' +
    Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64')
  const body = {
    model: DASHSCOPE_ASR_MODEL,
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data } }] }] },
    parameters: { format, language_hints: ['zh'] },
  }
  return request(
    connection,
    '/services/aigc/multimodal-generation/generation',
    body,
    signal,
    async (response) => {
      const result = await readJson(response)
      if (result?.error || result?.code || typeof result?.output?.text !== 'string')
        throw new ModelError('百炼语音识别未返回有效结果，请检查工作空间、录音格式和时长', 502)
      return transcription(result.output)
    },
  )
}

export function transcribe(
  connection: Connection,
  audio: Uint8Array<ArrayBuffer>,
  mime: string,
  signal: AbortSignal,
) {
  return transcribeWithEvidence(connection, audio, mime, signal).then(({ text }) => text)
}

export function transcribeWithEvidence(
  connection: Connection,
  audio: Uint8Array<ArrayBuffer>,
  mime: string,
  signal: AbortSignal,
) {
  const types: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/opus': 'opus',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
  }
  const type = mime.split(';')[0].trim().toLowerCase()
  if (!Object.hasOwn(types, type)) throw new ModelError('不支持的录音格式')
  if (connection.config.provider === 'dashscope') return dashScopeASR(connection, audio, types[type], signal)
  const form = new FormData()
  form.append('model', connection.config.model)
  form.append('file', new Blob([audio], { type }), 'speech.' + types[type])
  return request(connection, '/audio/transcriptions', form, signal, async (response) => {
    const result = await readJson(response)
    if (typeof result?.text !== 'string') throw new ModelError('语音识别服务未返回有效结果', 502)
    return transcription(result)
  })
}

export function streamSpeech(
  connection: Connection,
  input: string,
  signal: AbortSignal,
  write: (data: Uint8Array, mime: string, signal: AbortSignal) => void | Promise<void>,
  limit = 8 * 1024 * 1024,
  pauseDuringWrite = false,
) {
  function deliver(response: ModelResponse): typeof write {
    if (!pauseDuringWrite) return write
    return (data, mime, deadline) => response.waitForConsumer(() => write(data, mime, deadline))
  }
  if (connection.config.provider === 'minimax') {
    checkMiniMax(connection)
    return request(connection, '/t2a_v2', miniMaxRequest(connection.config, input), signal, (response) =>
      miniMaxAudio(frames(response, false), response.signal, deliver(response), limit),
    )
  }
  const { model, voice } = connection.config
  return request(
    connection,
    '/audio/speech',
    { model, voice, input, response_format: 'mp3' },
    signal,
    async (response) => {
      const type = response.headers.get('content-type')?.split(';')[0] ?? ''
      if (
        !/^audio\/(?:mpeg|mp3|wav|ogg|webm|x-wav|aac|flac)$/.test(type) &&
        type !== 'application/octet-stream'
      )
        throw new ModelError('语音合成服务未返回音频', 502)
      const mime = type.startsWith('audio/') ? type : 'audio/mpeg'
      const send = deliver(response)
      const bytes = await consumeBody(response, limit, (chunk) => send(chunk, mime, response.signal))
      if (!bytes) throw new ModelError('语音合成服务返回空音频', 502)
      return { bytes, mime }
    },
  )
}

export async function speech(connection: Connection, input: string, signal: AbortSignal) {
  const chunks: Uint8Array[] = []
  const { bytes, mime } = await streamSpeech(
    connection,
    input,
    signal,
    (chunk) => {
      chunks.push(chunk)
    },
    64 * 1024 * 1024,
  )
  return { audio: Buffer.concat(chunks, bytes), mime }
}
