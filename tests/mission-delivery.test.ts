import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import express, { type ErrorRequestHandler } from 'express'
import { deliveryEvents, type DeliveryDraft, type DeliveryState } from '../missionDelivery.ts'
import { createChallenges } from '../server/challenges.ts'
import { createGateway } from '../server/gateway.ts'
import { openStore } from '../server/store.ts'
import { environment } from './httpFixture.ts'

const url = '/challenges/delivery'
const rule: DeliveryDraft = {
  provider: 'feishu',
  name: '班组',
  origin: 'https://studio.example.test',
  enabled: false,
  events: [...deliveryEvents],
  reviewerIds: [],
  note: '请及时完成',
  reminderMinutes: 5,
  webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/fake-robot-1234',
  secret: 'local-test-secret',
}

test('管理员保管凭据，运营可调整编排，拒绝越权和陈旧版号，重启不暴露明文', async (t) => {
  const env = await environment(t)
  const { admin, guest, account } = env
  const operator = await account('operator'),
    agent = await account('agent')
  await guest.call(url, undefined, 403)
  await agent.call(url, undefined, 403)
  await operator.call(url + '/save', { version: 0, rule }, 403)
  await admin.call(url + '/save', { version: 0, rule: { ...rule, origin: 'https://host/path' } }, 400)
  const result: DeliveryState = await admin.call(url + '/save', { version: 0, rule })
  const { id, signed, ...fields } = result.rules[0]
  assert.equal(signed, true)
  assert.doesNotMatch(JSON.stringify(result), /webhook|fake-robot|local-test-secret/)
  await operator.call(url + '/delete', { version: 1, id }, 403)
  await operator.call(url + '/test', { version: 1, id }, 403)
  for (const edit of [{ secret: '' }, { webhook: rule.webhook }, { origin: 'https://other.test' }]) {
    await operator.call(url + '/save', { version: 1, rule: { ...fields, id, ...edit } }, 403)
  }
  const save = { version: 1, rule: { ...fields, id, note: '新的说明' } }
  const next = await operator.call(url + '/save', save)
  await admin.call(url + '/save', save, 409)
  assert.equal(next.rules[0].signed, true)
  await env.reopenWorkspace()
  assert.deepEqual(await operator.call(url), next)
  const db = new DatabaseSync(join(env.dir, 'challenges.sqlite'), { readOnly: true })
  try {
    assert.doesNotMatch(
      JSON.stringify(db.prepare('SELECT * FROM delivery_rules').get()),
      /feishu\.cn|fake-robot|local-test-secret/,
    )
  } finally {
    db.close()
  }
  const cleared = await admin.call(url + '/save', { version: 2, rule: { ...fields, id, secret: '' } })
  assert.equal(cleared.rules[0].signed, false)
  assert.deepEqual((await admin.call(url + '/delete', { version: 3, id })).rules, [])
})

// The only robot transport in these tests is the supplied in-process stub.
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-card-outbox-'))
  const store = openStore(dir, false, 'team-a')
  const gateway = createGateway({ ...store, dataDir: dir })
  const staff = (['admin', 'agent', 'agent'] as const).map((role, n) => ({
    role,
    name: '私密评审' + n,
    id: randomUUID(),
  }))
  const users = () => staff
  const [admin, a, b] = staff
  const sid = 'SC-LOCAL'
  const turn = { sessionId: sid, messageId: randomUUID() }
  store.state.sessions.push({
    id: sid,
    agentId: 'mia',
    status: 'active',
    name: '受保护',
    intents: [],
    createdAt: 1,
    updatedAt: 2,
    channel: 'chat',
    messages: [
      { id: turn.messageId, createdAt: 1, role: 'user', text: '客户隐私' },
      { id: randomUUID(), turnId: turn.messageId, createdAt: 2, role: 'assistant', text: '保密回复' },
    ],
  })
  const calls: string[] = []
  let fail = false
  let stall = false
  let aborted = false
  const transport: typeof fetch = async (_url, opts) => {
    calls.push(String(opts?.body))
    if (stall)
      return new Promise<Response>((_resolve, reject) => {
        opts!.signal!.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(Error('closed'))
          },
          { once: true },
        )
      })
    if (fail) throw Error(rule.webhook)
    return Response.json({ code: 0 })
  }
  const boot = () => createChallenges(dir, 'team-a', store, users, gateway, transport)
  let service = boot()
  const db = new DatabaseSync(join(dir, 'challenges.sqlite'))
  const app = express().use(express.json())
  app.use((req, res, next) => {
    res.locals.user = staff.find((u) => u.id === req.headers.user) ?? admin
    service.router(req, res, next)
  })
  const errors: ErrorRequestHandler = (e, _req, res, _next) => {
    res.status(400).json({ error: e.message })
  }
  const server = app.use(errors).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    service.close()
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  async function call(path: string, body?: unknown, status = 200, user = admin.id) {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', user },
      body: JSON.stringify(body),
    })
    const value = await res.json()
    assert.equal(res.status, status, JSON.stringify(value))
    return value
  }
  const state = (): Promise<DeliveryState> => call('/delivery')
  async function wait(event: string, status = 'sent') {
    for (let n = 0; n < 150; n++) {
      const val = await state()
      const log = val.logs.find((l) => l.event === event && l.status === status)
      if (log) return log
      await delay(10)
    }
    assert.fail(JSON.stringify(await state()))
  }
  const dispatch = { requestId: randomUUID(), title: '业务抽检', copies: 1, assignees: [a.id], turns: [turn] }
  return {
    a,
    b,
    dispatch,
    calls,
    call,
    state,
    db,
    wait,
    stalled: (value: boolean) => {
      stall = value
    },
    aborted: () => aborted,
    offline: (v: boolean) => {
      fail = v
    },
    reboot() {
      service.close()
      service = boot()
    },
  }
}

test('发卡和派题同事务，失败回滚不发，幂等重试、分歧与结算卡只发一次，未交提醒撤销', async (t) => {
  const f = await fixture(t)
  const { call, a, b, calls, db, wait, dispatch, state } = f
  const cfg = await call('/delivery/save', { version: 0, rule: { ...rule, enabled: true } })
  const input = {
    ...dispatch,
    assignees: [a.id, b.id],
    copies: 2,
    deliveryIds: [cfg.rules[0].id],
    deliveryVersion: 1,
  }
  await call('/', { ...input, deliveryVersion: 0 }, 409)
  db.exec(
    "CREATE TRIGGER fail_queue BEFORE INSERT ON delivery_outbox BEGIN SELECT RAISE(ABORT,'test_queue_failed'); END",
  )
  await call('/', input, 400)
  db.exec('DROP TRIGGER fail_queue')
  assert.equal(db.prepare('SELECT count(*) n FROM missions').get()!.n, 0)
  assert.equal(calls.length, 0)
  f.offline(true)
  const mission = await call('/', input)
  await call('/', input)
  const failed = await wait('assigned', 'failed')
  assert.doesNotMatch(failed.error!, /fake-robot/)
  f.offline(false)
  await call('/delivery/retry', { id: failed.id })
  await call('/delivery/retry', { id: failed.id }, 409)
  assert.equal((await wait('assigned')).attempts, 2)
  const path = '/' + mission.id
  const pass = { itemId: mission.items[0].id, verdict: 'pass', note: '盲票依据' }
  await call(path + '/vote', pass, 200, a.id)
  assert.equal(calls.length, 2)
  await call(path + '/vote', { ...pass, verdict: 'unsure' }, 200, b.id)
  await wait('disputed')
  await call(path + '/resolve', pass)
  await call(path + '/resolve', pass)
  await wait('completed')
  assert.equal((await state()).logs.find((l) => l.event === 'reminder')!.status, 'cancelled')
  assert.equal(calls.length, 4)
  for (const body of calls) {
    assert.ok(
      body.includes('https://studio.example.test/t/team-a/studio#quality/' + mission.id + '?tab=challenges'),
    )
    assert.doesNotMatch(body, /客户隐私|保密回复|私密评审|盲票依据|local-test-secret|fake-robot/)
  }
})

test('租户关闭中断发送，重开只标记未知结果，转派后禁止原群重试', async (t) => {
  const { a, b, dispatch, call, reboot, stalled, wait, calls, aborted } = await fixture(t)
  await call('/delivery/save', { version: 0, rule: { ...rule, enabled: true, reviewerIds: [a.id] } })
  stalled(true)
  const mission = await call('/', dispatch)
  await wait('assigned', 'sending')
  reboot()
  assert.equal(aborted(), true)
  const log = await wait('assigned', 'failed')
  assert.match(log.error!, /结果未知/)
  stalled(false)
  await call('/' + mission.id + '/reassign', { from: a.id, to: b.id })
  await call('/delivery/retry', { id: log.id }, 409)
  await wait('reminder', 'cancelled')
  assert.equal(calls.length, 1)
})

test('配置更换群地址后不向新群补投旧挑战，原分发请求重放保持幂等', async (t) => {
  const { a, dispatch, call, state, calls, wait } = await fixture(t)
  const cfg = await call('/delivery/save', { version: 0, rule: { ...rule, enabled: true } })
  const id = cfg.rules[0].id
  const input = { ...dispatch, deliveryIds: [id], deliveryVersion: 1 }
  const mission = await call('/', input)
  await wait('assigned')
  await call('/delivery/save', {
    version: 1,
    rule: { ...rule, id, enabled: true, webhook: rule.webhook + '-new' },
  })
  await wait('reminder', 'cancelled')
  assert.equal((await call('/', input)).id, mission.id)
  await call('/' + mission.id + '/vote', { itemId: mission.items[0].id, verdict: 'pass' }, 200, a.id)
  assert.equal((await state()).logs.length, 2)
  assert.equal(calls.length, 1)
})

test('分组转派触发、提醒重启补投、终止取消、未选规则不追溯', async (t) => {
  const { call, a, b, wait, state, db, calls, reboot, dispatch } = await fixture(t)
  const cfg = await call('/delivery/save', {
    version: 0,
    rule: { ...rule, enabled: true, reviewerIds: [b.id] },
  })
  const first = await call('/', { ...dispatch, deliveryIds: [] })
  await call('/' + first.id + '/reassign', { from: a.id, to: b.id })
  assert.equal((await state()).logs.length, 0)
  await call('/' + first.id + '/close', {})
  const mission = await call('/', { ...dispatch, requestId: randomUUID() })
  assert.equal((await state()).logs.length, 0)
  await call('/' + mission.id + '/reassign', { from: a.id, to: b.id })
  await wait('reassigned')
  const reminder = await wait('reminder', 'pending')
  db.prepare('UPDATE delivery_outbox SET dueAt=1 WHERE id=?').run(reminder.id)
  reboot()
  await wait('reminder')
  await call('/' + mission.id + '/close', {})
  const last = await call('/', { ...dispatch, requestId: randomUUID(), assignees: [b.id] })
  await wait('assigned')
  await call('/' + last.id + '/close', {})
  await wait('reminder', 'cancelled')
  assert.equal(calls.length, 3)
  await call('/delivery/test', { id: cfg.rules[0].id, version: 1 })
  await wait('test')
  assert.ok(calls.at(-1)!.includes('/t/team-a/studio#quality?tab=challenges'))
})
