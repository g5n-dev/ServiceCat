// Disposable, loopback-only HTTP fixture for the Studio benchmarks.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { request as http } from './bench-drive.ts'
import { createApp } from '../server/app.ts'
import type { Session, State, Task } from '../shared.ts'

export function count(value: string | undefined, fallback: number, label: string) {
  if (value === undefined) return fallback
  assert.ok(
    /^[0-9]+$/.test(value) && Number.isSafeInteger(+value) && +value > 0,
    label + ' must be a positive integer',
  )
  return +value
}

export type Fixture = {
  app: Awaited<ReturnType<typeof createApp>>['app']
  server: Server
  cookie: string
  state: State
  post: <T>(path: string, body: unknown) => Promise<T>
  get: (path: string) => Promise<Response>
  origin: string
  stop: AbortController
  revoke: () => void
}

export async function benchmark<T>(run: (fixture: Fixture) => Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'sc-bench-'))
  const stop = new AbortController()
  const password = randomBytes(24).toString('base64url')
  const env = {
    SERVICECAT_ADMIN_PASSWORD: password,
    SERVICECAT_MASTER_KEY: randomBytes(32).toString('base64'),
  }
  const original = Object.keys(env).map((key) => [key, process.env[key]] as const)
  try {
    Object.assign(process.env, env)
    const service = await createApp({ dataDir: root, detect: false, demos: false })
    try {
      const { state } = service.store
      assert.equal(state.models.length, 0)
      assert.ok(state.capabilities.every((c) => c.kind === 'builtin'))
      const server = service.app.listen(0, '127.0.0.1')
      try {
        await once(server, 'listening')
        const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
        let cookie = ''
        const request = (path: string, body?: unknown) => http(origin, cookie, stop.signal, path, body)
        async function post<R>(path: string, body: unknown): Promise<R> {
          const res = await request('/api' + path, body)
          const data = await res.json()
          if (path === '/auth/login') {
            cookie = res.headers.get('set-cookie')?.split(';')[0] || ''
            assert.ok(cookie, 'Admin login did not return a cookie')
          }
          return data
        }
        await post('/auth/login', { name: 'admin', password })
        const output = await run({
          app: service.app,
          server,
          cookie,
          state,
          post,
          get: request,
          origin,
          stop,
          revoke: service.auth.revokeAll,
        })
        // Check before service.close() can rewrite the database from memory.
        verifyStored(root, state)
        return output
      } finally {
        stop.abort()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
      }
    } finally {
      service.close()
    }
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

export function unique<T extends { id: string }>(items: T[], label: string) {
  const map = new Map<string, T>()
  for (const item of items) {
    assert.ok(
      typeof item.id === 'string' && item.id && !map.has(item.id),
      'Missing or duplicate ' + label + ' ID: ' + item.id,
    )
    map.set(item.id, item)
  }
  return map
}

function verifyStored(root: string, state: State) {
  const db = new DatabaseSync(join(root, 'studio.sqlite'), { readOnly: true })
  try {
    for (const [table, records] of [
      ['sessions', state.sessions],
      ['jobs', state.tasks],
    ] as const) {
      const expected = unique<Session | Task>(records, table)
      for (const { id, body } of db.prepare('SELECT id, body FROM ' + table).iterate()) {
        const row = expected.get(String(id))
        assert.ok(row, 'Unexpected stored ' + table + ' ID: ' + id)
        assert.deepEqual(JSON.parse(String(body)), JSON.parse(JSON.stringify(row)))
        expected.delete(String(id))
      }
      assert.equal(expected.size, 0, 'Missing persisted ' + table)
    }
    // The live state retains only the latest 3000 events. Check the full journal.
    const expected = new Map<string, string[]>()
    for (const session of state.sessions) {
      const events = ['session.started']
      const automatic = new Set(session.intents.map((intent) => intent.messageId))
      for (const m of session.messages) {
        const type =
          m.role === 'user'
            ? automatic.has(m.id)
              ? 'message.received'
              : 'message.user'
            : m.role === 'operator'
              ? 'message.operator'
              : 'response.generated'
        events.push(type + ':' + m.id)
      }
      expected.set(session.id, events)
    }
    for (const task of state.tasks) {
      const events = expected.get(task.sessionId)!
      events.push('execution.created:' + task.id, 'execution.' + task.status + ':' + task.id)
      if (task.status === 'completed') events.push('execution.dispatched:' + task.id)
    }
    const actual = new Map<string, string[]>()
    for (const { body } of db.prepare('SELECT body FROM events').iterate()) {
      const { type, sessionId, data, taskId } = JSON.parse(String(body))
      if (
        type !== 'session.started' &&
        type !== 'message.received' &&
        type !== 'message.user' &&
        type !== 'message.operator' &&
        type !== 'response.generated' &&
        !/^execution\.(created|dispatched|completed|waiting_approval|failed)$/.test(type)
      )
        continue
      if (!actual.has(sessionId)) actual.set(sessionId, [])
      actual.get(sessionId)!.push(type === 'session.started' ? type : type + ':' + (taskId || data.messageId))
    }
    assert.equal(actual.size, expected.size)
    for (const [id, types] of expected)
      assert.deepEqual(actual.get(id)?.sort(), types.sort(), 'Unexpected event counts for ' + id)
  } finally {
    db.close()
  }
}

export function verifyOrder(
  session: Session,
  intentIndex: number,
  task: Task,
  order: 'SC20260518' | 'SC20260519',
  turn = 0,
) {
  const user = session.messages[turn * 2]
  const reply = session.messages[turn * 2 + 1]
  const intent = session.intents[intentIndex]
  assert.equal(user.role, 'user')
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.turnId, user.id)
  assert.ok(!reply.streaming && !session.pendingReply)
  assert.equal(intent.messageId, user.id)
  assert.equal(intent.type, 'order.query')
  assert.equal(intent.status, 'completed')
  assert.equal(intent.entities.orderId, order)
  assert.equal(task.sessionId, session.id)
  assert.equal(task.intentId, intent.id)
  assert.equal(task.capabilityId, 'order.query')
  assert.equal(task.input.orderId, order)
  assert.equal(task.status, 'completed')
  assert.equal(task.attempts, 1)
  assert.ok(!task.error)
  const result = task.result as { orderId: string; status: string; message: string }
  const status = order === 'SC20260519' ? '已发货' : '未发货'
  assert.equal(result.orderId, order)
  assert.equal(result.status, status)
  assert.match(result.message, new RegExp(order + '.*' + status))
  const multiIntent = session.intents.some((other) => other.id !== intent.id && other.messageId === user.id)
  assert.equal(multiIntent ? reply.text.split('\n')[0] : reply.text, result.message)
}
