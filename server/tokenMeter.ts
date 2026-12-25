import { Worker } from 'node:worker_threads'
import { generationUsage, tokenCount, type Generation, type Generate } from '../models.ts'
import type { TokenCounts, TokenField } from '../usage.ts'

type Counts = { input: number; output: number }
let worker: Worker | undefined
let sequence = 0
const pending = new Map<number, (value?: Counts) => void>()

// The worker never receives a connection, key, attachment or session ID.
// Bound queued text and avoid delaying the reply if the worker is unavailable.
function count(parts: string[], reply: string): Promise<Counts> {
  const fallback = () => ({
    input: parts.reduce((n, text) => n + Math.ceil(Buffer.byteLength(text) / 3), 0),
    output: Math.ceil(Buffer.byteLength(reply) / 3),
  })
  if (pending.size >= 24 || parts.reduce((n, s) => n + s.length, reply.length) > 1_000_000)
    return Promise.resolve(fallback())
  return new Promise<Counts>((resolve) => {
    const id = ++sequence
    const timer = setTimeout(() => {
      // Bound the actual worker queue too. If it stalls, release all
      // waiting requests and start fresh for subsequent traffic.
      if (worker) {
        const stalled = worker
        worker = undefined
        void stalled.terminate()
        for (const finish of pending.values()) finish()
      }
    }, 2000)
    pending.set(id, (value) => {
      clearTimeout(timer)
      pending.delete(id)
      if (!pending.size) worker?.unref()
      resolve(value ?? fallback())
    })
    try {
      if (!worker) {
        const w = new Worker(new URL('./token-counter.mjs', import.meta.url), { execArgv: [], env: {} })
        worker = w
        w.on('message', ({ id, input, output }) => pending.get(id)?.({ input, output }))
        const unavailable = () => {
          if (worker !== w) return
          worker = undefined
          for (const finish of pending.values()) finish()
        }
        w.once('error', unavailable)
        w.once('exit', unavailable)
      }
      worker.ref()
      worker.postMessage({ id, parts, reply })
    } catch {
      pending.get(id)?.()
    }
  })
}

// Match a reported total exactly, never add the estimate on top of it.
// Explicit zero is a measurement. A total-only response has an uncertain
// split, so use the ratio of the two local measurements for that split.
export async function measureTokens(
  parts: string[],
  reply: string,
  reported: TokenCounts = { input: null, output: null, total: null },
  framing = 0,
): Promise<TokenCounts> {
  const { input, output, total } = reported
  if (input !== null && output !== null) return reported
  const estimated: TokenField[] = []
  if (input === null) estimated.push('input')
  if (output === null) estimated.push('output')
  if (total !== null && (input !== null || output !== null || total === 0)) {
    const i = input ?? total - (output ?? 0)
    return { input: i, output: total - i, total, estimated }
  }
  const local = await count(input === null ? parts : [], output === null ? reply : '')
  const incoming = input ?? local.input + framing
  const outgoing = output ?? local.output
  if (total !== null) {
    const i = Math.min(total, Math.round(total * (incoming / Math.max(1, incoming + outgoing))))
    return { input: i, output: total - i, total, estimated }
  }
  estimated.push('total')
  return { input: incoming, output: outgoing, total: tokenCount(incoming + outgoing), estimated }
}

export async function meterGeneration(
  request: Parameters<Generate>[0],
  result: Generation,
): Promise<Generation> {
  request.signal.throwIfAborted()
  const reported = generationUsage(result)
  if (reported.input !== null && reported.output !== null) return result
  const parts = request.messages.flatMap((m) => [m.role, m.content])
  if (request.ollamaSchema) parts.push(JSON.stringify(request.ollamaSchema))
  if (request.tools?.length) parts.push(JSON.stringify(request.tools))
  if (request.toolRounds?.length) parts.push(JSON.stringify(request.toolRounds))
  const output = result.toolCalls?.length ? JSON.stringify(result.toolCalls) : result.text
  // Approximate message boundaries. Images and vendor-side instructions are
  // not assigned arbitrary charges. Preserve only counts in the event.
  const usage = await measureTokens(parts, output, reported, 3 + 3 * request.messages.length)
  request.signal.throwIfAborted()
  return { ...result, inputTokens: usage.input!, outputTokens: usage.output!, usage }
}
