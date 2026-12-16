import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server/app.ts'
import type { EventRecord, Intent, Session } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

async function webhook(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-webhook-turn-'))
  const webhookKey = credential()
  const password = credential()
  const original = process.env.SERVICECAT_ADMIN_PASSWORD
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  const service = await createApp({ dataDir: dir, detect: false, demos: false, webhookKey }).finally(() => {
    if (original === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
    else process.env.SERVICECAT_ADMIN_PASSWORD = original
  })
  const server = service.app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    try {
      service.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api'
  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(res.status, 200)
    return res
  }
  const login = await post('/auth/login', { name: 'admin', password })
  await login.json()
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  async function send(
    text: string,
    sessionId?: string,
  ): Promise<{ sessionId: string; intent?: Intent; reply?: string }> {
    return (
      await post('/webhook', { agentId: 'mia', text, sessionId }, { authorization: 'Bearer ' + webhookKey })
    ).json()
  }
  const { sessionId } = await send('你好')
  const session = service.store.getSession(sessionId)!
  return {
    session,
    send: (text: string) => send(text, sessionId),
    partial: async (text: string): Promise<{ intent: Intent }> =>
      (await post('/sessions/' + sessionId + '/partial', { text }, { cookie })).json(),
  }
}

test('Webhook 短回应不携带前轮意图，正式输入替换临时意图后只返回本轮结果', async (t) => {
  const { session, send, partial } = await webhook(t)
  assert.deepEqual(await send('嗯嗯'), { sessionId: session.id })
  const preview = await partial('查昨天的订单')
  const result = await send('查询订单 SC20260519')
  assert.equal(result.intent?.id, preview.intent.id)
  assert.equal(result.intent?.revision, preview.intent.revision + 1)
  assert.equal(result.intent?.messageId, session.messages.at(-2)?.id)
  assert.match(result.reply!, /SC20260519.*已发货/)
  await partial('查昨天的订单')
  assert.deepEqual(await send('嗯嗯'), { sessionId: session.id })
})

test('Webhook 同会话并发打断时分别关联原消息，即使两次客户输入完全相同', async (t) => {
  const { session, send } = await webhook(t)
  const query = '查询订单 SC20260518'
  for (const next of ['你好', query]) {
    // Delay only the first turn. Its builtin task remains independent of the interrupted reply.
    session.simulation = { delayMs: 1500, fail: false }
    const first = send(query)
    for (let i = 0; i < 100 && !session.pendingReply; i++) await delay(5)
    const original = session.pendingReply?.turnId
    assert.ok(original)
    session.simulation.delayMs = 0
    const [a, b] = await Promise.all([first, send(next)])
    assert.equal(a.intent?.messageId, original)
    assert.equal(a.intent?.type, 'order.query')
    assert.equal(a.reply, undefined)
    const input = session.messages.findLast((m) => m.role === 'user')!
    assert.notEqual(input.id, original)
    assert.equal(b.intent?.messageId, input.id)
    assert.match(b.reply!, next === query ? /SC20260518.*未发货/ : /您好/)
  }
})

test('临时识别新增、修订、撤回及附和写入失败后均不污染同会话和其他会话', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  const { id }: Session = await admin.call('/sessions', { agentId: 'mia' }, 201)
  const other: Session = await admin.call('/sessions', { agentId: 'mia' }, 201)
  const path = '/sessions/' + id
  const session = store.getSession(id)!
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const row = db.prepare('SELECT body FROM sessions WHERE id=?')
  const read = (): Session => JSON.parse(String(row.get(id)!.body))
  const audit = (): EventRecord[] =>
    db
      .prepare("SELECT body FROM events WHERE json_extract(body,'$.sessionId')=? ORDER BY rowid")
      .all(id)
      .map((row) => JSON.parse(String(row.body)))
  const partial = (text: string, status = 200) => admin.call(path + '/partial', { text }, status)
  async function reject(text: string, type: string) {
    const before = structuredClone(session)
    const tail = session.intents.at(-1)
    const previous = read()
    const events = audit()
    store.emit('session.read', other.id)
    const queued = store.state.events.at(-1)!
    const history = structuredClone(store.state.events)
    db.exec(`CREATE TRIGGER reject_partial BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='${type}'
      BEGIN SELECT RAISE(ABORT,'test_partial_rejected'); END`)
    try {
      assert.deepEqual(await partial(text, 400), { error: 'test_partial_rejected' })
    } finally {
      db.exec('DROP TRIGGER reject_partial')
    }
    assert.equal(store.getSession(id), session)
    assert.equal(session.intents.at(-1), tail)
    assert.deepEqual(session, before)
    assert.deepEqual(store.state.events, history)
    assert.deepEqual(read(), previous)
    await admin.call('/sessions/' + other.id + '/read', {})
    assert.ok(db.prepare('SELECT id FROM events WHERE id=?').get(queued.id))
    assert.deepEqual(read(), previous)
    assert.deepEqual(audit(), events)
  }
  await reject('查订单 SC20260518', 'intent.hypothesis.updated')
  const first = await partial('查订单 SC20260518')
  const trace = audit().at(-1)!.traceId
  await reject('查订单 SC20260519', 'planning.prepared')
  await reject('', 'intent.withdrawn')
  await reject('嗯嗯', 'interaction.backchannel')
  const second = await partial('查订单 SC20260519')
  assert.equal(second.intent.id, first.intent.id)
  assert.equal(second.intent.revision, 2)
  await admin.call(path + '/messages', { text: '查订单 SC20260519' })
  const persisted = read()
  assert.equal(persisted.intents.length, 1)
  assert.equal(persisted.intents[0].revision, 3)
  assert.equal(persisted.intents[0].entities.orderId, 'SC20260519')
  assert.equal(audit().find((e) => e.type === 'message.received')?.traceId, trace)
  await env.reopenWorkspace()
  assert.deepEqual(env.store.getSession(id), persisted)
})
