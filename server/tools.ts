import { prepareSql, sqlLookup } from './sql.ts'
import { checkInput } from './toolValidation.ts'
import { checkOrderBinding, checkOrderResult, type OrderScope } from './orderConnector.ts'
import { overridesMethod } from '../capabilityRules.ts'
import type { Capability, Connection } from '../shared.ts'
import { agentCard, a2aRequest, a2aResponse } from './a2a.ts'
import { checkPath, checkTarget, serviceUrl, ToolError } from './connections.ts'

export { ToolError }

type Values = Record<string, unknown>
export function interpolate(template: string, values: Values, url = false) {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, key: string) => {
    const v = Object.hasOwn(values, key) ? values[key] : undefined
    if (v == null) throw new ToolError('缺少参数 · ' + key)
    const result = typeof v === 'string' ? v : JSON.stringify(v)
    return url ? encodeURIComponent(result) : result
  })
}

function validateUrl(template: string, values: Values, bound = false) {
  if (!/^https?:\/\/[^\s/{?#]+(?:[/?#]|$)/i.test(template)) throw new ToolError('请使用完整、固定的服务地址')
  const address = interpolate(template, values, true)
  if (bound) {
    const path = address.split('?', 1)[0].replace(/^https?:\/\/[^/]+/i, '')
    try {
      checkPath(decodeURIComponent(path))
    } catch {
      throw new ToolError('请求路径超出连接范围或编码无效')
    }
  }
  return serviceUrl(address)
}

function parameters(cap: Capability, input: Values): Values {
  let payload: unknown
  try {
    // Substitute string leaves after parsing to prevent user input changing JSON structure.
    const template = cap.body?.trim() || (cap.kind === 'a2a' ? '{"text":"{{text}}"}' : '')
    payload = template
      ? JSON.parse(template, (_key, value) => (typeof value === 'string' ? interpolate(value, input) : value))
      : input
  } catch (error) {
    if (error instanceof ToolError) throw error
    throw new ToolError('请求模板不是合法 JSON')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new ToolError('请求参数必须为 JSON 对象')
  checkInput(cap, payload)
  return payload as Values
}

export function prepare(cap: Capability, input: Values, scope?: OrderScope) {
  const payload = parameters(cap, input)
  if (cap.kind === 'sql') {
    const lookup = prepareSql(cap, payload)
    return { url: new URL('sqlite:' + cap.source), payload, lookup }
  }
  const url = validateUrl(cap.url || '', input, !!cap.connectionId && cap.kind === 'http')
  if (cap.kind === 'a2a' && (typeof payload.text !== 'string' || !payload.text.trim()))
    throw new ToolError('A2A 消息必须包含非空 text 字段')
  if (cap.kind === 'mcp' && !cap.tool) throw new ToolError('MCP 工具名未填写')
  if (cap.kind === 'http' && cap.method === 'GET') {
    for (const [key, value] of Object.entries(payload)) {
      if (!url.searchParams.has(key))
        url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  checkOrderBinding(cap, input, url, payload, scope)
  return { url, payload }
}

function credentials(token: string, connection?: Connection) {
  const mode = connection?.auth ?? (token ? 'bearer' : 'none')
  const headers = new Headers()
  const secrets: string[] = []
  if (mode === 'none') return { headers, secrets }
  if (!token || /[\x00-\x1f\x7f]/.test(token) || (mode !== 'basic' && token.trim() !== token))
    throw new ToolError('请检查能力凭据格式')
  try {
    if (mode === 'basic') {
      const encoded = Buffer.from(connection!.username + ':' + token).toString('base64')
      headers.set('Authorization', 'Basic ' + encoded)
      secrets.push(encoded)
    } else if (mode === 'header') headers.set(connection!.header!, token)
    else headers.set('Authorization', 'Bearer ' + token)
    secrets.push(token)
    return { headers, secrets }
  } catch {
    // Some fetch implementations include the rejected value in the error.
    throw new ToolError('请检查能力凭据格式')
  }
}

async function remote(url: URL, options: RequestInit) {
  try {
    const response = await fetch(url, { ...options, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new ToolError(
        '接口返回 HTTP ' + response.status,
        response.status >= 500,
        response.status >= 500 || response.status === 429,
      )
    }
    return response
  } catch (error) {
    if (error instanceof ToolError) throw error
    throw new ToolError('调用失败，请检查网络或服务地址', true, true)
  }
}

async function read(response: Response, secrets: string[], rpcId?: number, evidence = false) {
  if (!response.body) return null
  const decoder = new TextDecoder()
  const clean = (s: string) => secrets.reduce((text, secret) => text.replaceAll(secret, '[已隐藏]'), s)
  // Decode JSON escapes before redacting echoed credentials. A token in a
  // string must not alter the RPC envelope or unrelated numeric fields.
  const parse = (raw: string) => {
    if (!secrets.length) return JSON.parse(raw)
    return JSON.parse(raw, (_key, value) => {
      if (typeof value === 'string') return clean(value)
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).some((key) => secrets.some((secret) => key.includes(secret)))
      ) {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), item]))
      }
      return value
    })
  }
  const isSSE = response.headers.get('content-type')?.includes('text/event-stream')
  let text = '',
    length = 0
  try {
    for await (const bytes of response.body) {
      length += bytes.byteLength
      if (length > 262144) throw new ToolError('接口响应超过 256 KiB', true)
      text += decoder.decode(bytes, { stream: true })
      if (isSSE && rpcId !== undefined) {
        const frames = text.split(/\r?\n\r?\n/)
        text = frames.pop()!
        for (const frame of frames) {
          const data = frame
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5))
            .join('\n')
          if (!data) continue
          const item = parse(data)
          if (item.id === rpcId) return item
        }
      }
    }
    text = (text + decoder.decode()).trim()
    const mime = response.headers.get('content-type') ?? ''
    // Evidence exports may be a stream of JSON lines, not a single JSON envelope.
    if (evidence && /ndjson|jsonl|json-lines/i.test(mime)) return clean(text)
    if (rpcId !== undefined || mime.includes('json')) return parse(text)
    return clean(text)
  } catch (error) {
    if (error instanceof ToolError) throw error
    throw new ToolError('响应内容不完整或格式无效', true, true)
  }
}

export async function discoverA2A(address: string, token = '', connection?: Connection) {
  const url = validateUrl(address, {})
  if (connection) checkTarget(connection, 'a2a', url)
  if (url.pathname.endsWith('/')) url.pathname += '.well-known/agent-card.json'
  const { headers: h, secrets } = credentials(token, connection)
  h.set('Accept', 'application/json')
  const response = await remote(url, { method: 'GET', headers: h, signal: AbortSignal.timeout(15000) })
  const card = agentCard(await read(response, secrets))
  const target = validateUrl(card.url, {})
  // Discovery never contacts the advertised endpoint. A client retaining
  // credentials must deliberately connect a different origin separately.
  if (token && target.origin !== url.origin) throw new ToolError('A2A 服务地址与卡片不同源，请勿转发凭据')
  return { ...card, url: target.href }
}

type Continuation = { cursor: string; session: string | null; protocol: string | null; seq: number }
async function mcp(
  url: URL,
  token: string,
  signal: AbortSignal,
  connection?: Connection,
  resume?: Continuation,
  revalidate?: () => void,
) {
  const { headers: common, secrets } = credentials(token, connection)
  common.set('Content-Type', 'application/json')
  common.set('Accept', 'application/json, text/event-stream')
  let seq = resume?.seq ?? 0
  async function rpc(method: string, params?: Values, notify = false, key?: string) {
    // An approval covers one configuration. Each awaited handshake step
    // gives the operator a chance to revoke access before the next request.
    if (method !== 'initialize') revalidate?.()
    const id = notify ? undefined : ++seq
    const h = new Headers(common)
    if (key) h.set('Idempotency-Key', key)
    const response = await remote(url, {
      method: 'POST',
      signal,
      headers: h,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (notify) {
      await response.body?.cancel()
      return
    }
    const session = response.headers.get('mcp-session-id')
    if (session) common.set('MCP-Session-Id', session)
    const msg = await read(response, secrets, id)
    if (msg?.id !== id || msg?.jsonrpc !== '2.0') throw new ToolError('MCP 响应不匹配', true)
    if (msg.error || !msg.result || msg.result.isError) throw new ToolError('MCP 调用失败 · ' + method)
    return msg.result
  }
  if (resume) {
    if (resume.session) common.set('MCP-Session-Id', resume.session)
    if (resume.protocol) common.set('MCP-Protocol-Version', resume.protocol)
  } else {
    const hello = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'ServiceCat', version: '1.0' },
    })
    if (hello.protocolVersion) common.set('MCP-Protocol-Version', hello.protocolVersion)
    await rpc('notifications/initialized', undefined, true)
  }
  return {
    rpc,
    next: (cursor: string) => ({
      cursor,
      seq,
      session: common.get('MCP-Session-Id'),
      protocol: common.get('MCP-Protocol-Version'),
    }),
  }
}

type McpTool = { name: string; description: string; inputSchema?: unknown }
export async function discoverMCPPage(
  url: string,
  token: string,
  connection?: Connection,
  resume?: Continuation,
  signal = AbortSignal.timeout(15000),
) {
  const target = validateUrl(url, {})
  if (connection) checkTarget(connection, 'mcp', target)
  const { rpc, next } = await mcp(target, token, signal, connection, resume)
  const res = await rpc('tools/list', resume ? { cursor: resume.cursor } : {})
  if (!Array.isArray(res.tools)) throw new ToolError('MCP 服务没有返回工具列表')
  const tools: McpTool[] = []
  for (const tool of res.tools) {
    if (typeof tool?.name === 'string')
      tools.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema,
      })
  }
  if (res.nextCursor && typeof res.nextCursor !== 'string') throw new ToolError('MCP 分页标识无效')
  return { tools, continuation: res.nextCursor ? next(res.nextCursor) : undefined }
}

// Preserve the original bounded batch API for non-interactive clients.
export async function discoverMCP(url: string, token = '', connection?: Connection) {
  const tools: McpTool[] = []
  const signal = AbortSignal.timeout(15000)
  let resume: Continuation | undefined
  for (let page = 0; page < 8; page++) {
    const result = await discoverMCPPage(url, token, connection, resume, signal)
    tools.push(...result.tools)
    if (!result.continuation) break
    resume = result.continuation
  }
  return tools
}

export async function callTool(
  cap: Capability,
  input: Values,
  key: string,
  token: string,
  signal: AbortSignal,
  connection?: Connection,
  {
    scope,
    purpose,
    prepared,
    revalidate,
    sqlDir,
  }: {
    scope?: OrderScope
    purpose?: 'evidence'
    prepared?: ReturnType<typeof prepare>
    revalidate?: () => void
    sqlDir?: string
  } = {},
) {
  signal.throwIfAborted()
  if (purpose === 'evidence' && (cap.kind !== 'http' || cap.method !== 'GET'))
    throw new ToolError('请选择可用的低风险只读 HTTP GET 能力')
  if (cap.connectionId !== undefined && cap.connectionId !== connection?.id)
    throw new ToolError('绑定的连接不可用')
  const { url, payload, lookup } = prepared ?? prepare(cap, input, scope)
  if (cap.kind === 'sql') {
    if (!lookup || connection || token) throw new ToolError('SQL 仅使用租户数据源，不能附带网络地址或凭据')
    return mapReply(cap, await sqlLookup(sqlDir, cap, lookup, signal))
  }
  if (purpose === 'evidence' && [...url.searchParams.keys()].some(overridesMethod))
    throw new ToolError('请选择可用的低风险只读 HTTP GET 能力')
  if (connection) checkTarget(connection, cap.kind, url)
  if (cap.kind === 'mcp') {
    const { rpc } = await mcp(url, token, signal, connection, undefined, revalidate)
    const res = await rpc('tools/call', { name: cap.tool, arguments: payload }, false, key)
    return checkOrderResult(cap, input, res.structuredContent ?? res.content, 200, scope)
  }
  const { headers: h, secrets } = credentials(token, connection)
  if (cap.kind === 'a2a') {
    const version = cap.a2aVersion ?? '1.0'
    h.set('Content-Type', 'application/json')
    h.set('Accept', 'application/json')
    h.set('A2A-Version', version)
    h.set('Idempotency-Key', key)
    const body = a2aRequest(version, key, payload.text as string)
    const response = await remote(url, { method: 'POST', headers: h, signal, body: JSON.stringify(body) })
    const result = a2aResponse(version, await read(response, secrets, body.id))
    if ('error' in result) throw new ToolError(result.error, result.uncertain)
    return checkOrderResult(cap, input, result, 200, scope)
  }
  const method = cap.method || 'POST'
  h.set('Idempotency-Key', key)
  if (method !== 'GET') h.set('Content-Type', 'application/json')
  const response = await remote(url, {
    method,
    signal,
    headers: h,
    body: method === 'GET' ? undefined : JSON.stringify(payload),
  })
  const result = await read(response, secrets, undefined, purpose === 'evidence')
  if (purpose === 'evidence' && result == null) throw new ToolError('接口未返回有效的评测数据')
  const value = httpResult(
    purpose === 'evidence' ? result : checkOrderResult(cap, input, result, response.status, scope),
    response.status,
  )
  return purpose === 'evidence' ? value : mapReply(cap, value)
}

export function httpResult(result: unknown, status = 200) {
  const value = result as { success?: unknown; ok?: unknown; error?: unknown } | null
  if (value?.success === false || value?.ok === false || value?.error) throw new ToolError('接口返回业务失败')
  return result ?? { status }
}

// Keep the business result available for review. A missing reply field must
// never retry a successful write or leak an unrelated customer-facing field.
export function mapReply(cap: Capability, raw: unknown) {
  if (!cap.replyPath || (cap.kind !== 'http' && cap.kind !== 'sql')) return raw
  let value = raw
  for (const part of cap.replyPath.split('.')) {
    value =
      value && typeof value === 'object' && Object.hasOwn(value, part) ? (value as Values)[part] : undefined
  }
  const message = typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
  if (message?.trim()) return { message, raw }
  const rows = (raw as Values)?.rows
  if (cap.kind === 'sql' && Array.isArray(rows) && !rows.length) return { message: '未查询到匹配记录。', raw }
  return { raw, mappingError: '未找到可用的回复字段' }
}
