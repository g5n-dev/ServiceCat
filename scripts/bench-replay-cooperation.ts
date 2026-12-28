// node --import tsx scripts/bench-replay-cooperation.ts [pairs=10] [abortMs=2] [health|chat] [sandbox|formal]
// A real HTTP client in another thread can cancel or probe health even when
// the server's event loop cannot run its own timers. All data is disposable.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { SandboxEvaluation } from '../sandbox.ts'
import type { State } from '../shared.ts'
import { latency } from './bench-stats.ts'

const mode = isMainThread ? (process.argv[5] ?? 'sandbox') : workerData.mode
assert.ok(mode === 'sandbox' || mode === 'formal')
const formal = mode === 'formal'
const size = 100
const depth = 40
const path = '/api/evaluations/run'
const anchor = 'SC20260518'
const expected = (i: number) => (i % 2 ? 'order.refund' : 'order.cancel')
const origin = (i: number) => ({ kind: 'turn' as const, sessionId: 's' + i, messageId: i + '-' + depth })
// The same monotonic clock is available on both sides of the worker boundary.
const now = () => Number(process.hrtime.bigint()) / 1e6
const timeout = () => AbortSignal.timeout(30000)
const orderFor = (turn: number) => (turn % 2 ? 'SC20260519' : 'SC20260518')

function populate(state: State, mark: (i: number) => void) {
  assert.equal(state.models.length, 0)
  assert.ok(state.capabilities.every((c) => c.kind === 'builtin'))
  state.sessions = Array.from({ length: size }, (_, i) => {
    const history = Array<string>(depth - 2).fill('营业时间')
    history.push(i % 2 ? '申请退款' : '取消订单', '查物流 SC20260519', anchor)
    return {
      id: origin(i).sessionId,
      name: '',
      agentId: 'mia',
      channel: 'chat',
      status: 'active',
      createdAt: i,
      updatedAt: i,
      intents: [],
      messages: history.map((text, j) => ({ id: i + '-' + j, role: 'user', text, createdAt: j })),
    }
  })
  // Unlike a sandbox, a formal run replaces the evaluation records.
  // Observe its first visit to each persistent anchor instead.
  if (formal)
    state.sessions.forEach((session, i) => {
      Object.defineProperty(session.messages[depth], 'text', {
        enumerable: true,
        get() {
          mark(i)
          return anchor
        },
      })
    })
  state.evaluations = state.sessions.map((session, i) => ({
    id: 'e' + i,
    agentId: session.agentId,
    text: anchor,
    origin: origin(i),
    // Both implementations first read the expected label in routeResult,
    // after context.plan() returned, then read it again for the output row.
    get expected() {
      if (!formal) mark(i)
      return expected(i)
    },
  }))
}

// POST /messages acknowledges only after runtime.send has finished. Check
// the actual assistant reply and its dispatch outside the timed HTTP call.
function verifyReply(state: State, id: string, turn: number, receipt: string) {
  const session = state.sessions.find((s) => s.id === id)!
  const order = orderFor(turn)
  const status = turn % 2 ? '已发货' : '未发货'
  assert.ok(!session.sandbox && !session.pendingReply)
  assert.equal(session.messages.length, 2 * (turn + 1))
  assert.equal(session.intents.length, turn + 1)
  assert.equal(state.tasks.length, turn + 1)
  const [user, reply] = session.messages.slice(-2)
  assert.equal(user.role, 'user')
  assert.equal(user.clientMessageId, receipt)
  assert.equal(user.text, '查订单 ' + order)
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.turnId, user.id)
  assert.ok(!reply.streaming)
  assert.ok(reply.text.includes('订单 ' + order + ' 当前状态为「' + status + '」'))
  const intent = session.intents[turn]
  assert.equal(intent.messageId, user.id)
  assert.equal(intent.type, 'order.query')
  assert.equal(intent.entities.orderId, order)
  assert.equal(intent.status, 'completed')
  const job = state.tasks[0]
  assert.equal(job.sessionId, id)
  assert.equal(job.intentId, intent.id)
  assert.equal(job.capabilityId, 'order.query')
  assert.equal(job.input.orderId, order)
  assert.equal(job.status, 'completed')
  assert.equal(job.attempts, 1)
  assert.equal((job.result as { message: string }).message, reply.text)
  assert.equal(state.events.filter((e) => e.type === 'execution.dispatched' && e.taskId === job.id).length, 1)
  assert.equal(state.events.findLast((e) => e.type === 'response.generated')?.data.messageId, reply.id)
}

async function client() {
  const port = parentPort!
  const { root, cookie, abortMs, chat } = workerData
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/)
  const message = (path: string, body: unknown) =>
    fetch(root + path, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: timeout(),
      redirect: 'error',
    })
  let sessionId: string | undefined
  let turn = 0
  if (chat) {
    const created = await message('/api/sessions', { agentId: 'mia', channel: 'chat' })
    assert.equal(created.status, 201)
    sessionId = ((await created.json()) as { id: string }).id
    assert.ok(sessionId)
  }
  port.postMessage(sessionId ?? null)
  for (;;) {
    const [cancel] = await once(port, 'message')
    const controller = new AbortController()
    const trigger = once(port, 'message', { signal: timeout() })
    const start = now()
    const batch = fetch(root + path, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(formal ? {} : { sandbox: { tools: {} } }),
      signal: AbortSignal.any([controller.signal, timeout()]),
      redirect: 'error',
    }).then(async (response) => {
      assert.equal(response.status, 200)
      const rows = (await response.json()) as SandboxEvaluation[]
      const end = now()
      assert.equal(rows.length, size)
      rows.forEach((row, i) => {
        assert.equal(row.id, 'e' + i)
        assert.equal(row.text, anchor)
        assert.deepEqual(row.origin, origin(i))
        assert.equal(row.contextCount, formal ? undefined : depth)
        assert.equal(row.contextError, undefined)
        assert.equal(row.actual, expected(i))
        assert.equal(row.passed, true)
        assert.deepEqual(row.steps, formal ? undefined : [])
      })
      return end - start
    })
    const probe = async () => {
      await trigger
      if (cancel) {
        await delay(abortMs)
        const abortAt = now()
        controller.abort()
        return { abortAt }
      }
      if (sessionId) {
        const clientMessageId = randomUUID()
        const text = '查订单 ' + orderFor(turn++)
        const begin = now()
        const response = await message('/api/sessions/' + sessionId + '/messages', { text, clientMessageId })
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { ok: true })
        const end = now()
        return { probeMs: end - begin, probeAt: end, clientMessageId }
      }
      const begin = now()
      const health = await fetch(root + '/api/health', {
        headers: { cookie },
        signal: timeout(),
        redirect: 'error',
      })
      assert.equal(health.status, 200)
      assert.deepEqual(await health.json(), { ok: true })
      const end = now()
      return { probeMs: end - begin, probeAt: end }
    }
    const [batchMs, result] = await Promise.all([
      batch.catch((error) => {
        if (!controller.signal.aborted || error.name !== 'AbortError') throw error
        return null
      }),
      probe(),
    ])
    port.postMessage({ batchMs, ...result })
  }
}

async function measure(dir: string, pairs: number, abortMs: number, chat: boolean) {
  const password = randomBytes(24).toString('base64url')
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  process.env.SERVICECAT_MASTER_KEY = randomBytes(32).toString('base64')
  const { createApp } = await import('../server/app.ts')
  const service = await createApp({ dataDir: dir, demos: false, detect: false })
  const server = service.app.listen(0, '127.0.0.1')
  let worker: Worker | undefined
  try {
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const root = 'http://127.0.0.1:' + address.port
    const login = await fetch(root + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password }),
      signal: timeout(),
      redirect: 'error',
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    await login.arrayBuffer()
    const { state } = service.store
    let marks: number[] | undefined
    populate(state, (i) => {
      if (!marks || marks.length !== i) return
      marks.push(now())
      if (i === 0) peer.postMessage('first row')
    })
    const before = structuredClone(state)
    const peer = new Worker(new URL(import.meta.url), { workerData: { root, cookie, abortMs, chat, mode } })
    worker = peer
    const [sessionId] = await once(peer, 'message', { signal: timeout() })
    assert.equal(!!sessionId, chat)
    const batchMs: number[] = []
    const probeMs: number[] = []
    const abortDelay: number[] = []
    const computed: number[] = []
    const afterAbort: number[] = []
    let responsive = 0
    let completed = 0
    let abortedCommits = 0
    // One unreported pair warms both connections and the planner.
    for (let n = -1; n < pairs; n++) {
      for (const cancel of [false, true]) {
        const closed = new Promise<{ finished: boolean; at: number }>((resolve) => {
          server.prependOnceListener('request', (req, res) => {
            assert.equal(req.url, path)
            res.once('close', () => resolve({ finished: res.writableFinished, at: now() }))
          })
        })
        const prior = state.evaluations
        marks = []
        const response = once(peer, 'message', { signal: timeout() })
        peer.postMessage(cancel)
        const [[result], close] = await Promise.all([response, closed])
        await setImmediate()
        const rows = marks
        marks = undefined
        assert.ok(rows.length > 0)
        if (cancel) {
          assert.equal(result.batchMs, null, 'The batch finished before cancellation. Reduce abortMs.')
          assert.ok(result.abortAt >= rows[0])
          if (formal && prior !== state.evaluations) abortedCommits++
          if (n < 0) continue
          abortDelay.push(result.abortAt - rows[0])
          computed.push(rows.length)
          afterAbort.push(rows.filter((time) => time >= result.abortAt).length)
          if (close.finished) completed++
        } else {
          assert.ok(close.finished && result.batchMs > 0)
          assert.equal(rows.length, size)
          if (formal) {
            assert.notEqual(prior, state.evaluations)
            assert.equal(state.evaluations.length, size)
            for (const [i, row] of state.evaluations.entries()) {
              assert.equal(row.id, 'e' + i)
              assert.equal(row.actual, expected(i))
              assert.equal(row.passed, true)
              assert.ok(row.at)
            }
          }
          if (chat) verifyReply(state, sessionId, n + 1, result.clientMessageId)
          if (n < 0) continue
          batchMs.push(result.batchMs)
          probeMs.push(result.probeMs)
          if (result.probeAt < close.at) responsive++
        }
      }
    }
    // Remove only the authenticated chat's own records from the comparison.
    // Orders, all replay inputs, evaluation results and configuration must
    // be identical to the state before the worker opened its connection.
    const after = structuredClone(state)
    if (chat) {
      assert.equal(state.tasks.length, pairs + 1)
      assert.equal(state.sessions.find((s) => s.id === sessionId)?.messages.length, 2 * (pairs + 1))
      after.sessions = after.sessions.filter((s) => s.id !== sessionId)
      after.tasks = after.tasks.filter((t) => t.sessionId !== sessionId)
      after.events = after.events.filter((e) => e.sessionId !== sessionId)
    }
    if (formal) {
      assert.equal(after.events.length, pairs + 1 + abortedCommits)
      assert.ok(after.events.every((e) => e.type === 'config.evaluations.run'))
      after.events = []
      after.evaluations = after.evaluations.map(({ actual: _a, passed: _p, at: _t, ...row }) => row)
    }
    assert.deepEqual(after, before)
    assert.equal(after.tasks.length, 0)
    assert.equal(after.events.length, 0)
    const changes = formal
      ? {
          formal: {
            successfulCommits: pairs + 1,
            abortedCommits,
            includesWarmup: true,
            unrelatedStateUnchanged: true,
            tasks: after.tasks.length,
          },
        }
      : { sandbox: { stateUnchanged: true, tasks: after.tasks.length, events: after.events.length } }
    return {
      name: formal ? 'formal-cooperation' : 'replay-cooperation',
      node: process.version,
      pairs,
      size,
      depth,
      success: {
        batch: latency(batchMs),
        ...(chat
          ? { chat: latency(probeMs), chatBeforeBatchEnd: responsive }
          : { health: latency(probeMs), healthBeforeBatchEnd: responsive }),
      },
      cancellation: {
        requestedMs: abortMs,
        afterFirstRow: latency(abortDelay),
        rowsComputed: computed,
        rowsAfterAbort: afterAbort,
        serverFinished: completed,
      },
      sideEffects: chat
        ? {
            ...changes,
            chat: {
              sessions: 1,
              replies: pairs + 1,
              warmupReplies: 1,
              tasks: state.tasks.length,
              events: state.events.length,
            },
          }
        : (changes.sandbox ?? changes.formal),
    }
  } finally {
    await worker?.terminate()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    service.close()
  }
}

if (isMainThread) {
  const pairs = Number(process.argv[2] ?? 10)
  const abortMs = Number(process.argv[3] ?? 2)
  const probe = process.argv[4] ?? 'health'
  assert.ok(probe === 'health' || probe === 'chat')
  assert.ok(Number.isSafeInteger(pairs) && pairs > 0)
  assert.ok(Number.isSafeInteger(abortMs) && abortMs >= 0)
  const dir = mkdtempSync(join(tmpdir(), 'sc-replay-cooperation-'))
  try {
    console.log(JSON.stringify(await measure(dir, pairs, abortMs, probe === 'chat')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else await client()
