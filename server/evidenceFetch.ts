import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { State } from '../shared.ts'
import { canFetchEvidence, sensitiveField, validFetchParam } from '../evidenceFetch.ts'
import { resolveCapability } from './connections.ts'
import { delimited, separator } from './evidenceInput.ts'
import { callTool } from './tools.ts'

const invalid = '接口未返回有效的评测数据'
const unavailable = '请选择可用的低风险只读 HTTP GET 能力'
const input = z.strictObject({
  capabilityId: z.string().regex(/^[\w.:-]{1,128}$/),
  params: z
    .custom<Record<string, string>>((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 32)
        return false
      return Object.entries(value).every(([key, text]) => validFetchParam(key, text))
    })
    .optional(),
})

function extract(data: unknown, secrets: string[]) {
  // Structured keys are removed, while credentials repeated inside free text
  // are suppressed without discarding the rest of that sample.
  const clean = (s: string) => {
    if (
      /\b(?:bearer|basic)\s+\S+|(?:api[-_ ]?key|access[-_ ]?key|token|authorization|secret|password|cookie|密码|密钥|令牌)["']?\s*[:=：]/i.test(
        s,
      )
    )
      return '[已隐藏]'
    return secrets.reduce((value, secret) => value.replaceAll(secret, '[已隐藏]'), s)
  }
  function redact(value: unknown, depth = 0): unknown {
    if (depth > 32) throw Error(invalid)
    if (typeof value === 'string') return clean(value)
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !sensitiveField(key))
        .map(([key, item]) => [clean(key), redact(item, depth + 1)]),
    )
  }
  if (data && typeof data === 'object') return JSON.stringify(redact(data))
  if (typeof data !== 'string' || !data.trim()) throw Error(invalid)
  const text = data
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim()
  const first = text.split('\n', 1)[0]
  if (/^[\[{]/.test(first) || first.includes('{"')) {
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      // Only the structured JSON part of a prefixed log line is imported.
      return text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          const pos = line.indexOf('{')
          if (pos < 0) throw Error(invalid)
          return JSON.stringify(redact(JSON.parse(line.slice(pos))))
        })
        .join('\n')
    }
    return JSON.stringify(redact(json))
  }
  const delimiter = separator(first, { format: 'auto' })
  const rows = delimited(text, delimiter)
  if (!rows.length) throw Error(invalid)
  const keys = [...rows[0].data.keys()].filter((key) => !sensitiveField(key))
  if (!keys.length) throw Error(invalid)
  const cell = (value: string) => {
    const s = clean(value)
    return s.includes(delimiter) || /["\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s
  }
  return [
    keys.map(cell).join(delimiter),
    ...rows.map(({ data }) => keys.map((k) => cell(String(data.get(k)))).join(delimiter)),
  ].join('\n')
}

export async function fetchEvidence(
  state: State,
  body: unknown,
  decrypt: (secret: string) => string,
  signal: AbortSignal,
) {
  const { capabilityId, params } = input.parse(body)
  if (state.policy.approval === 'all') throw Error('当前策略要求审批，不能直接取数')
  const saved = state.capabilities.find((item) => item.id === capabilityId)
  if (!saved || !canFetchEvidence(state, saved)) throw Error(unavailable)
  const cap = resolveCapability(state, saved)
  const connection = state.connections?.find((c) => c.id === cap.connectionId)
  const token = cap.secret ? decrypt(cap.secret) : ''
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(cap.timeoutMs)])
  let data: unknown
  try {
    data = await callTool(cap, params ?? {}, randomUUID(), token, deadline, connection, {
      purpose: 'evidence',
    })
  } catch (err) {
    if (deadline.aborted) throw Error('只读取数超时，请稍后重试')
    throw err
  }
  if (
    !state.capabilities.includes(saved) ||
    !canFetchEvidence(state, saved) ||
    (connection && !state.connections?.includes(connection))
  )
    throw Error(unavailable)
  const secrets = token ? [token] : []
  if (connection?.auth === 'basic')
    secrets.push(Buffer.from(connection.username + ':' + token).toString('base64'))
  let content: string
  try {
    content = extract(data, secrets)
  } catch {
    // A parser error can include a raw extract or a credential.
    throw Error(invalid)
  }
  if (Buffer.byteLength(content) > 262144) throw Error('接口响应超过 256 KiB')
  return { content }
}
