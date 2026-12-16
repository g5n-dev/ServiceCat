// The same closed-loop HTTP workload can run locally or in a separate process.
// IPC happens between stages only. No database access or business logic in the client.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import type { RequestListener } from 'node:http'
import type { Fixture } from './bench-local.ts'
import { latency } from './bench-stats.ts'

export type Operation = { path: string; body: unknown }
export type Batch = {
  origin: string
  cookie: string
  workers: number
  stage: string
  items: Operation[]
  timing: boolean
}
export type Received = { start: number; sent: number; end: number }
export type Handled = { arrival: number; finish: number }
type Reply = { rows: Received[]; results: unknown[]; elapsed: number }

// Monotonic clock shared by processes on this host. Check the causal order
// on every request rather than inferring a delay by subtracting percentiles.
const now = () => Number(process.hrtime.bigint()) / 1e6

export async function request(
  origin: string,
  cookie: string,
  signal: AbortSignal,
  path: string,
  body?: unknown,
  tag?: string,
) {
  assert.ok(path.startsWith('/api/'))
  const res = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie, 'Content-Type': 'application/json', ...(tag && { 'X-Bench-Id': tag }) },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    redirect: 'error',
  })
  const expected = body !== undefined && (path === '/api/sessions' || path === '/api/auth/users') ? 201 : 200
  if (res.status !== expected) {
    await res.body?.cancel()
    assert.fail(path + ' failed with HTTP ' + res.status)
  }
  return res
}

export async function drive({ origin, cookie, workers, stage, items, timing }: Batch): Promise<Reply> {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const abort = new AbortController()
  const results: unknown[] = []
  const rows: Received[] = []
  const outgoing = channel('undici:client:sendHeaders')
  const sends = new Map<string, number>()
  function noteHeaders(event: unknown) {
    const time = now()
    const { headers } = event as { headers: string }
    const id = /^x-bench-id: ([\w-]+)\r?$/im.exec(headers)?.[1]
    if (id) sends.set(id, sends.has(id) ? NaN : time)
  }
  let next = 0
  if (timing) outgoing.subscribe(noteHeaders)
  const begin = now()
  await Promise.all(
    Array.from({ length: workers }, async () => {
      try {
        while (next < items.length && !abort.signal.aborted) {
          const index = next++
          const { path, body } = items[index]
          const tag = timing ? stage + '-' + index : undefined
          const start = now()
          const response = await request(origin, cookie, abort.signal, '/api' + path, body, tag)
          results[index] = await response.json()
          rows[index] = { start, end: now(), sent: tag ? (sends.get(tag) ?? NaN) : start }
        }
      } catch (error) {
        abort.abort(error)
      }
    }),
  ).finally(() => {
    if (timing) outgoing.unsubscribe(noteHeaders)
  })
  abort.signal.throwIfAborted()
  return { rows, results, elapsed: now() - begin }
}

export function correlate(rows: Received[], handled: Map<string, Handled>, stage: string) {
  assert.equal(handled.size, rows.length, 'Unexpected server sample count')
  const pairs = rows.map(({ start, sent, end }, index) => {
    const req = handled.get(stage + '-' + index)
    assert.ok(req, 'Missing paired request')
    assert.ok(
      start <= sent && sent <= req.arrival && req.arrival <= end && end > start && req.finish >= req.arrival,
      'Invalid request clock order',
    )
    return {
      total: end - start,
      setup: sent - start,
      waiting: req.arrival - sent,
      after: end - req.arrival,
      server: req.finish - req.arrival,
    }
  })
  const tail = pairs.toSorted((a, b) => b.total - a.total).slice(0, Math.ceil(rows.length / 20))
  const total = tail.reduce((s, r) => s + r.total, 0)
  const share = (key: 'setup' | 'waiting' | 'after') =>
    +((100 * tail.reduce((s, r) => s + r[key], 0)) / total).toFixed(2)
  return {
    server: latency(pairs.map((r) => r.server)),
    clientSetup: latency(pairs.map((r) => r.setup)),
    dispatchWait: latency(pairs.map((r) => r.waiting)),
    fromDispatch: latency(pairs.map((r) => r.after)),
    slowest5Percent: {
      n: tail.length,
      clientSetupPercent: share('setup'),
      dispatchWaitPercent: share('waiting'),
      fromDispatchPercent: share('after'),
    },
  }
}

export function createDriver({ origin, cookie, server, stop }: Fixture, split: boolean, timing: boolean) {
  const child = split
    ? fork(new URL('./bench-worker.ts', import.meta.url), [], {
        execArgv: process.execArgv.includes('--experimental-transform-types')
          ? ['--experimental-transform-types']
          : ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        serialization: 'advanced',
      })
    : undefined
  if (child) stop.signal.addEventListener('abort', () => child.kill(), { once: true })
  async function run(batch: Batch): Promise<Reply> {
    if (!child) return drive(batch)
    const { signal } = stop
    if (!child.connected) throw Error('Benchmark client disconnected')
    const listen = new AbortController()
    const aborted = AbortSignal.any([signal, listen.signal])
    const pending = Promise.race([
      once(child, 'message', { signal: aborted }).then(([result]) => result as Reply),
      once(child, 'exit', { signal: aborted }).then(([code]) => {
        throw Error('Benchmark client exited: ' + code)
      }),
    ])
    try {
      child.send(batch)
      return await pending
    } finally {
      listen.abort()
    }
  }
  return async function measure<T>(stage: string, items: Operation[], workers: number, record = timing) {
    const handled = new Map<string, Handled>()
    let invalidId = false
    const onRequest: RequestListener = (req, res) => {
      const entry = { arrival: now(), finish: NaN }
      const tag = req.headers['x-bench-id']
      if (typeof tag !== 'string' || handled.has(tag)) {
        invalidId = true
        return
      }
      handled.set(tag, entry)
      res.once('finish', () => {
        entry.finish = now()
      })
    }
    if (record) server.prependListener('request', onRequest)
    try {
      const { rows, elapsed, results } = await run({ origin, cookie, workers, stage, items, timing: record })
      assert.ok(!invalidId, 'Missing or duplicate request ID')
      assert.equal(rows.length, items.length)
      assert.equal(results.length, items.length)
      const stats = {
        requests: rows.length,
        elapsedMs: +elapsed.toFixed(2),
        requestsPerSecond: Math.round((rows.length * 1000) / elapsed),
        ...latency(rows.map((r) => r.end - r.start)),
        ...(record ? correlate(rows, handled, stage) : {}),
      }
      return { results: results as T[], stats }
    } finally {
      if (record) server.off('request', onRequest)
    }
  }
}
