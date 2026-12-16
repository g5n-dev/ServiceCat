import { createHash, randomUUID } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'

const text = z.string().trim().min(1).max(12000)
const sessionId = z
  .string()
  .max(128)
  .regex(/^SC-[a-zA-Z0-9-]+$/)
const requestId = z.string().regex(/^[\x21-\x7e]{1,128}$/)
const optionalIds = { sessionId: sessionId.optional(), requestId: requestId.optional() }
const input = z.object({ text, ...optionalIds }).strict()
type Input = z.infer<typeof input>
type Answer = { sessionId: string; reply: string }
type Options = {
  name: string
  model: string
  baseUrl: string
  ask: (input: Input) => Promise<Answer>
}
const tool = 'servicecat_ask'
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']
const metadata = z.record(z.string(), z.unknown()).optional()
const rpc = z
  .object({
    jsonrpc: z.literal('2.0'),
    method: z.string().min(1),
    id: z.union([z.string().max(256), z.int()]).optional(),
    params: z.unknown().optional(),
  })
  .strict()
const invocation = z.object({ name: z.literal(tool), arguments: input, _meta: metadata }).strict()
const completion = z
  .object({
    model: z.string(),
    ...optionalIds,
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            content: z.union([
              text,
              z
                .array(z.object({ type: z.literal('text'), text }).strict())
                .min(1)
                .max(64),
            ]),
          })
          .strict(),
      )
      .min(1)
      .max(128),
    stream: z.boolean().optional(),
    stream_options: z.object({ include_usage: z.boolean().optional() }).strict().optional(),
    n: z.literal(1).optional(),
    // Sampling and generation controls are owned by the bound assistant.
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    max_tokens: z.int().positive().optional(),
    max_completion_tokens: z.int().positive().optional(),
  })
  .strict()
const message = { messageId: requestId, contextId: sessionId.optional(), metadata }
const send = z
  .object({
    message: z
      .object({
        ...message,
        role: z.literal('ROLE_USER'),
        parts: z
          .array(z.object({ text, mediaType: z.literal('text/plain').optional(), metadata }).strict())
          .min(1)
          .max(64),
      })
      .strict(),
    configuration: z
      .object({
        returnImmediately: z.literal(false).optional(),
        acceptedOutputModes: z.array(z.literal('text/plain')).optional(),
      })
      .strict()
      .optional(),
    metadata,
  })
  .strict()
const legacySend = z
  .object({
    message: z
      .object({
        ...message,
        kind: z.literal('message').optional(),
        role: z.literal('user'),
        parts: z
          .array(z.object({ kind: z.literal('text'), text, metadata }).strict())
          .min(1)
          .max(64),
      })
      .strict(),
    configuration: z
      .object({
        blocking: z.literal(true).optional(),
        acceptedOutputModes: z.array(z.literal('text/plain')).optional(),
      })
      .strict()
      .optional(),
    metadata,
  })
  .strict()

function validated(req: Request, raw: unknown) {
  const parsed = input.safeParse(raw)
  if (!parsed.success) return
  const value = parsed.data
  const key = req.get('Idempotency-Key')
  const session = req.get('X-ServiceCat-Session')
  if (key !== undefined) {
    if (!requestId.safeParse(key).success || (value.requestId && value.requestId !== key)) return
    value.requestId = key
  }
  if (session !== undefined) {
    if (!sessionId.safeParse(session).success || (value.sessionId && value.sessionId !== session)) return
    value.sessionId = session
  }
  return value
}
function jsonError(res: Response, status: number, chat = false) {
  const message =
    status === 400 ? '请求参数无效，仅支持绑定智能体的纯文本对话' : '请求未完成，请核对会话后重试'
  return res
    .status(status)
    .json(
      chat
        ? { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } }
        : { error: message },
    )
}
function rpcError(res: Response, id: unknown, code: number, message: string, status = 200) {
  return res.status(status).json({ jsonrpc: '2.0', id, error: { code, message } })
}
function agentCard({ name, baseUrl }: Options, legacy: boolean) {
  const url = baseUrl + '/a2a'
  const common = {
    name,
    description: 'ServiceCat customer support',
    version: '1.0.0',
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      { id: tool, name, description: 'Ask the assigned assistant a text question.', tags: ['support'] },
    ],
  }
  if (legacy)
    return {
      ...common,
      url,
      protocolVersion: '0.3.0',
      preferredTransport: 'JSONRPC',
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      security: [{ bearer: [] }],
    }
  return {
    ...common,
    supportedInterfaces: ['1.0', '0.3'].map((protocolVersion) => ({
      url,
      protocolBinding: 'JSONRPC',
      protocolVersion,
    })),
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  }
}

// Authentication, session ownership, concurrency and replay are centralized
// by the caller. Each accepted envelope maps to exactly one text turn.
export function createEntryProtocols(options: Options) {
  const router = Router()
  const { model } = options
  const created = Math.floor(Date.now() / 1000)
  async function invoke(value: Input, res: Response): Promise<Answer | number> {
    try {
      const result = await options.ask(value)
      if (!sessionId.safeParse(result.sessionId).success || typeof result.reply !== 'string') return 502
      res.set('X-ServiceCat-Session', result.sessionId)
      return { sessionId: result.sessionId, reply: result.reply }
    } catch (e) {
      const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
      return typeof status === 'number' && [400, 401, 403, 404, 409, 413, 422, 429, 503, 504].includes(status)
        ? status
        : 502
    }
  }
  router.post('/messages', async (req, res) => {
    const value = validated(req, req.body)
    if (!value) return jsonError(res, 400)
    const result = await invoke(value, res)
    if (typeof result === 'number') return jsonError(res, result)
    res.json(result)
  })
  router.get('/v1/models', (_req, res) =>
    res.json({ object: 'list', data: [{ id: model, object: 'model', created, owned_by: 'servicecat' }] }),
  )
  router.post('/v1/chat/completions', async (req, res) => {
    const parsed = completion.safeParse(req.body)
    if (!parsed.success || parsed.data.model !== model) return jsonError(res, 400, true)
    const { messages, stream, stream_options, sessionId, requestId } = parsed.data
    const last = messages.at(-1)!
    if (last.role !== 'user') return jsonError(res, 400, true)
    const value = validated(req, {
      text:
        typeof last.content === 'string' ? last.content : last.content.map((part) => part.text).join('\n'),
      sessionId,
      requestId,
    })
    if (!value) return jsonError(res, 400, true)
    const result = await invoke(value, res)
    if (typeof result === 'number') return jsonError(res, result, true)
    const meta = {
      id: 'chatcmpl-' + randomUUID(),
      created: Math.floor(Date.now() / 1000),
      model,
      sessionId: result.sessionId,
    }
    const message = { role: 'assistant', content: result.reply }
    if (!stream)
      return res.json({
        ...meta,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: 'stop' }],
      })
    // ask resolves after the complete turn. Emit the real reply as one delta.
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    })
    function chunk(delta: object, finish_reason: 'stop' | null) {
      res.write(
        'data: ' +
          JSON.stringify({
            ...meta,
            object: 'chat.completion.chunk',
            // This adapter receives no token counters from the bound assistant.
            usage: stream_options?.include_usage ? null : undefined,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    }
    chunk(message, null)
    chunk({}, 'stop')
    res.end('data: [DONE]\n\n')
  })

  // Stateless Streamable HTTP: no persistent GET stream or session negotiation.
  router.get('/mcp', (_req, res) => res.set('Allow', 'POST').status(405).end())
  router.post('/mcp', async (req, res) => {
    const protocol = req.get('MCP-Protocol-Version')
    if (protocol && !protocols.includes(protocol))
      return rpcError(res, null, -32600, 'Unsupported MCP version', 400)
    const parsed = rpc.safeParse(req.body)
    if (!parsed.success) return rpcError(res, null, -32600, 'Invalid Request', 400)
    const { id, method, params } = parsed.data
    if (id === undefined && method.startsWith('notifications/')) return res.status(202).end()
    if (id === undefined) return rpcError(res, null, -32600, 'Request ID required', 400)
    const done = (result: unknown) => res.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') {
      const init = z.object({ protocolVersion: z.string().min(1) }).safeParse(params)
      if (!init.success) return rpcError(res, id, -32602, 'Invalid params')
      const version = init.data.protocolVersion
      return done({
        protocolVersion: protocols.includes(version) ? version : protocols[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'ServiceCat', version: '1.0.0' },
      })
    }
    if (method === 'ping') return done({})
    if (method === 'tools/list')
      return done({
        tools: [
          {
            name: tool,
            description: 'Ask ' + options.name + ' a text question.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 12000 },
                sessionId: { type: 'string', pattern: '^SC-[a-zA-Z0-9-]+$', maxLength: 128 },
                requestId: { type: 'string', pattern: '^[!-~]{1,128}$' },
              },
            },
          },
        ],
      })
    if (method !== 'tools/call') return rpcError(res, id, -32601, 'Method not found')
    const args = invocation.safeParse(params)
    const value = args.success && validated(req, args.data.arguments)
    if (!value) return rpcError(res, id, -32602, 'Invalid tool or arguments')
    const result = await invoke(value, res)
    if (typeof result === 'number')
      return done({ isError: true, content: [{ type: 'text', text: 'Request failed' }] })
    return done({ content: [{ type: 'text', text: result.reply }], structuredContent: result })
  })

  router.get('/.well-known/agent-card.json', (req, res) =>
    res.json(agentCard(options, req.get('A2A-Version') === '0.3')),
  )
  router.post('/a2a', async (req, res) => {
    const parsed = rpc.safeParse(req.body)
    if (!parsed.success || parsed.data.id === undefined)
      return rpcError(res, null, -32600, 'Invalid Request', 400)
    const { id, method, params } = parsed.data
    const legacy = method === 'message/send'
    if (!legacy && method !== 'SendMessage') return rpcError(res, id, -32601, 'Method not found')
    const version = req.get('A2A-Version')
    if (version && version !== (legacy ? '0.3' : '1.0'))
      return rpcError(res, id, -32602, 'Unsupported A2A version')
    const body = (legacy ? legacySend : send).safeParse(params)
    if (!body.success) return rpcError(res, id, -32602, 'Only synchronous user text is supported')
    const message = body.data.message
    const value = validated(req, {
      text: message.parts.map((p) => p.text).join('\n'),
      sessionId: message.contextId,
      requestId: message.messageId,
    })
    if (!value) return rpcError(res, id, -32602, 'Invalid params')
    const result = await invoke(value, res)
    if (typeof result === 'number') return rpcError(res, id, -32603, 'Request failed')
    const messageId = createHash('sha256')
      .update(JSON.stringify([result.sessionId, message.messageId]))
      .digest('hex')
    const contextId = result.sessionId
    const reply = legacy
      ? {
          kind: 'message',
          messageId,
          contextId,
          role: 'agent',
          parts: [{ kind: 'text', text: result.reply }],
        }
      : { message: { messageId, contextId, role: 'ROLE_AGENT', parts: [{ text: result.reply }] } }
    return res.json({ jsonrpc: '2.0', id, result: reply })
  })
  return router
}
