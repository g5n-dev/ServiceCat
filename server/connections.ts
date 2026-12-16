import type { Capability, Connection, State } from '../shared.ts'

export class ToolError extends Error {
  constructor(
    message: string,
    readonly uncertain = false,
    readonly transient = false,
  ) {
    super(message)
  }
}

export function serviceUrl(address: string) {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new ToolError('请使用完整、固定的服务地址')
  }
  if (url.username || url.password || url.hash) throw new ToolError('地址不能包含凭证或锚点')
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw new ToolError('外部能力须使用 HTTPS，本机调试可使用 HTTP')
  return url
}

// Validate both the configured path and its expanded form. URL would silently
// collapse a user-supplied ".." segment before a subsequent prefix check.
export function checkPath(path: string) {
  if (
    /^\/\/|^\/?[a-z][a-z\d+.-]*:|[\\#\x00-\x1f\x7f]|%(?:25|5c|2f|2e|00)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(path)
  )
    throw new ToolError('HTTP 连接仅支持基地址下的相对路径和查询参数')
}

const reserved =
  /^(?:accept|authorization|cache-control|connection|cookie2?|date|dnt|expect|forwarded|host|idempotency-key|keep-alive|origin|permissions-policy|pragma|range|referer|set-cookie|te|trailer|transfer-encoding|upgrade|user-agent|via|x-http-method|x-http-method-override|x-method-override)$|^(?:a2a|accept|access-control|content|mcp|proxy|sec|x-forwarded)-/i

export function validateConnection(c: Connection) {
  if (!/^https?:\/\/[^/\s@?#]+(?:[/?]|$)/i.test(c.url) || /[\s{}\\#\x00-\x1f\x7f]/.test(c.url))
    throw new ToolError('连接地址必须固定，不能包含模板、凭证或锚点')
  if (c.kind === 'http') {
    if (c.url.includes('?')) throw new ToolError('HTTP 连接基地址不能带查询参数，请在能力中设置')
    checkPath(c.url.replace(/^https?:\/\/[^/]+/i, ''))
  }
  serviceUrl(c.url)
  if (!['http', 'mcp', 'a2a'].includes(c.kind) || !['none', 'bearer', 'basic', 'header'].includes(c.auth))
    throw new ToolError('不支持的连接协议或认证方式')
  if (c.auth === 'basic' && (!c.username?.trim() || /[:\x00-\x1f\x7f]/.test(c.username)))
    throw new ToolError('Basic 认证需要用户名且不能包含冒号或控制字符')
  if (
    c.auth === 'header' &&
    (!c.header || !/^[a-z][a-z\d_-]{0,127}$/i.test(c.header) || reserved.test(c.header.replaceAll('_', '-')))
  )
    throw new ToolError('自定义认证头名称无效或与保留请求头冲突')
}

// This check also protects callers such as discovery and draft trials that
// operate outside the scheduler. Never send a credential to another origin.
export function checkTarget(c: Connection, kind: Capability['kind'], target: URL) {
  validateConnection(c)
  if (!c.enabled) throw new ToolError('连接已停用')
  if (c.kind !== kind) throw new ToolError('连接与能力协议不匹配')
  const base = new URL(c.url)
  const inside =
    kind === 'http'
      ? target.pathname === base.pathname ||
        target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')
      : base.href === target.href
  if (target.origin !== base.origin || !inside) throw new ToolError('请求地址超出连接范围')
}

// A resolved target is short-lived. Share only validator identity with its
// registered capability, never the resolved URL, headers or credentials.
const schemaKeys = new WeakMap<Capability, object>()
export function schemaKey(cap: Capability) {
  let key = schemaKeys.get(cap)
  if (!key) {
    key = {}
    schemaKeys.set(cap, key)
  }
  return key
}

export function resolveCapability(state: State, cap: Capability): Capability {
  if (cap.connectionId === undefined) return cap
  const c = state.connections?.find((x) => x.id === cap.connectionId)
  if (!c) throw new ToolError('绑定的连接不存在')
  const relative = cap.url ?? ''
  let url = c.url
  if (c.kind === 'http') {
    if (relative !== relative.trim() || /[\\#\x00-\x1f\x7f]/.test(relative))
      throw new ToolError('HTTP 连接仅支持相对路径和查询参数')
    checkPath(relative.split('?', 1)[0])
    if (relative)
      url = relative.startsWith('?')
        ? url + relative
        : url.replace(/\/$/, '') + '/' + relative.replace(/^\//, '')
  } else if (relative) throw new ToolError('MCP 和 A2A 使用连接的固定地址，能力地址必须留空')
  checkTarget(c, cap.kind, serviceUrl(url))
  const resolved = { ...cap, url, secret: c.auth === 'none' ? undefined : c.secret }
  if (cap.schema) schemaKeys.set(resolved, schemaKey(cap))
  return resolved
}
