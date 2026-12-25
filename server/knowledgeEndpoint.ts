import { z } from 'zod'
import { checkPath, serviceUrl } from './connections.ts'

const maxBytes = 256 * 1024
export const env = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/)
export const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!/^https?:\/\/[^/\s@?#]+(?:\/|$)/i.test(value) || /[\s{}\\?#\x00-\x1f\x7f]/.test(value)) return false
    try {
      serviceUrl(value)
      checkPath(value.replace(/^https?:\/\/[^/]+/i, ''))
      return true
    } catch {
      return false
    }
  })
export function credential(key: string) {
  const value = process.env[key]
  if (!value || !/^[\x21-\x7E]{1,4096}$/.test(value)) throw Error('Missing knowledge credential')
  return value
}

// Callers control their own (shorter) overall budget. The transport also
// enforces an absolute limit for chunked or compressed responses.
export async function postKnowledge(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: deadline,
  })
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel()
    throw Error('Knowledge source unavailable')
  }
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw Error('Knowledge result too large')
    parts.push(Buffer.from(chunk))
  }
  deadline.throwIfAborted()
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}
