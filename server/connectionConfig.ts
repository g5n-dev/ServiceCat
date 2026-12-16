import { z } from 'zod'
import type { Connection, State } from '../shared.ts'
import { validateConnection } from './connections.ts'

const input = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(/^[\w.:-]{1,128}$/),
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  kind: z.enum(['http', 'mcp', 'a2a']),
  auth: z.enum(['none', 'bearer', 'basic', 'header']),
  url: z.string().trim().min(1).max(4096),
  header: z.string().trim().max(128).optional(),
  username: z.string().trim().max(256).optional(),
  secret: z.string().max(4096).optional(),
  clearSecret: z.boolean().optional(),
  hasSecret: z.boolean().optional(),
})

// Credentials belong to one service, protocol and authorization scheme. Edits to
// labels or availability can retain them; routing changes require fresh consent.
export function saveConnection(state: State, body: unknown, encrypt: (s: string) => string) {
  const { secret, clearSecret, hasSecret: _, ...data } = input.parse(body)
  const list = [...(state.connections ?? [])]
  const current = list.find((c) => c.id === data.id)
  if (current && current.kind !== data.kind && state.capabilities.some((c) => c.connectionId === current.id))
    throw Error('连接器仍有能力引用，请先解除绑定')
  const item: Connection = {
    ...data,
    username: data.auth === 'basic' ? data.username : undefined,
    header: data.auth === 'header' ? data.header : undefined,
  }
  validateConnection(item)
  if (item.auth === 'none') {
    if (secret) throw Error('免认证连接器不能设置凭据')
  } else {
    if (clearSecret) throw Error('清除凭据请切换为免认证')
    if (secret) {
      if (
        !secret.trim() ||
        /[\r\n\0]/.test(secret) ||
        (item.auth !== 'basic' && !/^[\x20-\x7e]+$/.test(secret))
      )
        throw Error('请检查能力凭据格式')
      item.secret = encrypt(item.auth === 'basic' ? secret : secret.trim())
    } else {
      if (!current?.secret) throw Error('请填写连接器凭据')
      if (
        current.url !== item.url ||
        current.auth !== item.auth ||
        current.kind !== item.kind ||
        current.header !== item.header ||
        current.username !== item.username
      )
        throw Error('连接方式或地址变更，请重新输入凭据')
      item.secret = current.secret
    }
  }
  if (current) list[list.indexOf(current)] = item
  else list.push(item)
  return { connections: list, id: item.id }
}

export function deleteConnection(state: State, id: string) {
  if (!state.connections?.some((c) => c.id === id)) throw Error('连接器不存在')
  if (state.capabilities.some((c) => c.connectionId === id)) throw Error('连接器仍有能力引用，请先解除绑定')
  return state.connections.filter((c) => c.id !== id)
}

export function discoveryConnection(
  state: State,
  kind: 'a2a' | 'mcp',
  request: { connectionId?: string; url: string; secret?: string; clearSecret?: boolean },
) {
  if (!request.connectionId) return
  const c = state.connections?.find((c) => c.id === request.connectionId)
  if (!c || !c.enabled || c.kind !== kind) throw Error('连接器不可用或协议不匹配')
  if (request.url !== c.url || request.secret || request.clearSecret)
    throw Error('请使用连接器设置的地址与凭据')
  validateConnection(c)
  return c
}
