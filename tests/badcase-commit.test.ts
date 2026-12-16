import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { BadCase } from '../badcases.ts'
import type { Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

const fields = { cause: 'intent', status: 'open', expected: 'order.query', owner: '', outcome: '', notes: '' }
const manual = { ...fields, agentId: 'mia', text: '取消订单 SC20260518', status: 'closed' }

async function fixture(t: TestContext) {
  const env = await environment(t)
  const { admin } = env
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const config = db.prepare("SELECT json_extract(body,'$.badCases','$.evaluations') AS cases FROM workspace")
  const reviews = db.prepare(
    "SELECT id, json_extract(body,'$.turnReviews') AS reviews FROM sessions ORDER BY id",
  )
  const audit = db.prepare(
    "SELECT body FROM events WHERE json_extract(body,'$.type') LIKE 'config.badcase.%' ORDER BY rowid",
  )
  const savedReviews = () => reviews.all().map((row) => [row.id, JSON.parse(String(row.reviews))])
  const persisted = () => [config.get(), savedReviews(), audit.all()]
  const read = async (): Promise<State> => admin.call('/state')
  const snapshot = ({ badCases, evaluations, sessions, events }: State) => ({
    badCases,
    evaluations,
    reviews: sessions.map((s) => s.turnReviews),
    events,
  })
  async function reject(action: string, path: string, body: unknown) {
    const { state } = env.store
    const old = snapshot(state)
    const before = structuredClone(old)
    const visible = snapshot(await read())
    const saved = persisted()
    // Abort the last write, after the workspace and any reviewed session have been written.
    db.exec(`CREATE TRIGGER reject_badcase BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='config.badcase.${action}'
      BEGIN SELECT RAISE(ABORT,'test_badcase_rejected'); END`)
    try {
      assert.deepEqual(await admin.call(path, body, 400), { error: 'test_badcase_rejected' })
    } finally {
      db.exec('DROP TRIGGER reject_badcase')
    }
    assert.deepEqual(persisted(), saved)
    assert.deepEqual(snapshot(state), before)
    assert.equal(state.badCases, old.badCases)
    assert.equal(state.evaluations, old.evaluations)
    state.sessions.forEach((s, i) => assert.equal(s.turnReviews, old.reviews[i]))
    assert.deepEqual(snapshot(await read()), visible)
    // Closing flushes pending writes. No rejected audit event or partial change may survive.
    await env.reopenWorkspace()
    assert.deepEqual(persisted(), saved)
    assert.deepEqual(snapshot(await read()), visible)
  }
  const actions = () => audit.all().map((e) => JSON.parse(String(e.body)).type)
  const create = async (): Promise<BadCase> => admin.call('/badcases', manual, 201)
  return { env, admin, read, reject, actions, create, savedReviews }
}

test('收录失败时保留两轮复核，重开重试只撤销对应轮次', async (t) => {
  const { env, admin, reject, read, actions, savedReviews } = await fixture(t)
  const { id }: Session = await env.guest.call('/sessions', {}, 201)
  for (const text of ['查询订单 SC20260519', '查询物流 SC20260519'])
    await env.guest.call('/sessions/' + id + '/messages', { text })
  const [a, b] = (await read()).sessions[0].messages.filter((m) => m.role === 'user')
  for (const { id: messageId } of [a, b])
    await admin.call('/quality/review', { sessionId: id, messageId, action: 'pass', expectedAt: null })
  const body = { ...fields, sessionId: id, messageId: a.id }
  await reject('created', '/badcases', body)
  const original = env.store.getSession(id)!.turnReviews!
  const before = structuredClone(original)
  const added: BadCase = await admin.call('/badcases', body, 201)
  assert.deepEqual(original, before)
  assert.deepEqual(savedReviews(), [[id, { [b.id]: before[b.id] }]])
  assert.equal((await admin.call('/badcases', body, 409)).id, added.id)
  await env.reopenWorkspace()
  const state = await read()
  assert.deepEqual(state.badCases, [added])
  assert.deepEqual(state.sessions[0].turnReviews, { [b.id]: before[b.id] })
  await admin.call('/badcases', { ...body, messageId: b.id }, 201)
  assert.deepEqual(savedReviews(), [[id, null]])
  await env.reopenWorkspace()
  assert.equal((await read()).sessions[0].turnReviews, undefined)
  assert.deepEqual(actions(), ['config.badcase.created', 'config.badcase.created'])
})

test('复测写入失败保留关闭状态和原版本，重试后才重开问题', async (t) => {
  const { admin, reject, create, actions } = await fixture(t)
  const { id, updatedAt } = await create()
  const path = '/badcases/' + id + '/retest'
  await reject('tested', path, { updatedAt })
  const tested: BadCase = await admin.call(path, { updatedAt })
  assert.equal(tested.status, 'fixing')
  assert.equal(tested.actual, 'order.cancel')
  assert.equal(tested.passed, false)
  assert.ok(tested.updatedAt > updatedAt)
  assert.deepEqual(actions(), ['config.badcase.created', 'config.badcase.tested'])
})

test('转正式用例写入失败不遗留关联，重试和重复提交只生成一条用例', async (t) => {
  const { admin, reject, read, create, actions } = await fixture(t)
  const { id, updatedAt } = await create()
  const path = '/badcases/' + id + '/promote'
  await reject('promoted', path, { updatedAt })
  const promoted: BadCase = await admin.call(path, { updatedAt })
  assert.ok(promoted.updatedAt > updatedAt)
  assert.deepEqual(await admin.call(path, { updatedAt: promoted.updatedAt }), promoted)
  assert.equal((await read()).evaluations.filter((e) => e.id === 'bc-' + id).length, 1)
  assert.deepEqual(actions(), ['config.badcase.created', 'config.badcase.promoted'])
})

test('重新标注失败保留案例与正式用例的复测结果，重试同时清理两处旧结果', async (t) => {
  const { env, admin, reject, read, create, actions } = await fixture(t)
  const created = await create()
  const path = '/badcases/' + created.id
  const tested: BadCase = await admin.call(path + '/retest', { updatedAt: created.updatedAt })
  const promoted: BadCase = await admin.call(path + '/promote', { updatedAt: tested.updatedAt })
  await admin.call('/evaluations/run', {})
  const formal = (state: State) => state.evaluations.find((e) => e.id === 'bc-' + created.id)!
  assert.equal(formal(await read()).passed, false)
  const body = { updatedAt: promoted.updatedAt, expected: 'order.cancel', status: 'review' }
  await reject('updated', path, body)
  const old = [env.store.state.badCases![0], formal(env.store.state)]
  const before = structuredClone(old)
  const edited: BadCase = await admin.call(path, body)
  assert.deepEqual(old, before)
  assert.ok(edited.updatedAt > promoted.updatedAt)
  await env.reopenWorkspace()
  const state = await read()
  assert.deepEqual(state.badCases, [edited])
  for (const item of [edited, formal(state)]) {
    assert.equal(item.expected, body.expected)
    assert.equal(item.at, undefined)
    assert.equal(item.actual, undefined)
    assert.equal(item.passed, undefined)
  }
  assert.deepEqual(
    actions(),
    ['created', 'tested', 'promoted', 'updated'].map((a) => 'config.badcase.' + a),
  )
})
