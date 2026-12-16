import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { CardTemplate } from '../cards.ts'
import type { EventRecord, Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'

async function fixture(t: TestContext) {
  const env = await environment(t)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const read = db.prepare('SELECT body FROM workspace WHERE id=1')
  const events = db.prepare(
    "SELECT body FROM events WHERE json_extract(body,'$.type') LIKE 'config.cards.%' ORDER BY rowid",
  )
  const cards = (): CardTemplate[] => JSON.parse(String(read.get()!.body)).cards
  const audit = (): EventRecord[] => events.all().map((e) => JSON.parse(String(e.body)))
  const current = async (): Promise<State> => env.admin.call('/state')
  async function reject(action: string, request: () => Promise<unknown>) {
    const original = env.store.state.cards
    const before = structuredClone(original)
    const log = structuredClone(env.store.state.events)
    const history = audit()
    // Reject the last audit insert, after SQLite has already accepted the workspace snapshot.
    db.exec(`CREATE TRIGGER reject_card BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='config.cards.${action}'
      BEGIN SELECT RAISE(ABORT,'test_card_rejected'); END`)
    try {
      assert.deepEqual(await request(), { error: 'test_card_rejected' })
    } finally {
      db.exec('DROP TRIGGER reject_card')
    }
    assert.equal(env.store.state.cards, original)
    assert.deepEqual(original, before)
    assert.deepEqual((await current()).cards, before)
    assert.deepEqual(env.store.state.events, log)
    assert.deepEqual(cards(), before)
    assert.deepEqual(audit(), history)
    // A later full save must not flush the failed operation or either replacement event.
    await env.reopenWorkspace()
    assert.deepEqual((await current()).cards, before)
    assert.deepEqual(cards(), before)
    assert.deepEqual(audit(), history)
  }
  return { env, cards, audit, reject }
}

test('新建、改稿、停用与删除卡片写入失败，重开后沿用原时间戳重试，每次只保留一条审计', async (t) => {
  const { env, cards, audit, reject } = await fixture(t)
  const { admin } = env
  const source = cards()[0]
  const { id, updatedAt } = source
  const draft = { ...source.draft, theme: 'orange' }
  const create = { id: 'second', draft }
  await reject('saved', () => admin.call('/cards', create, 400))
  const created: CardTemplate = await admin.call('/cards', create)
  assert.equal(created.version, 0)
  const edit = { id, updatedAt, draft }
  await reject('saved', () => admin.call('/cards', edit, 400))
  const edited: CardTemplate = await admin.call('/cards', edit)
  assert.ok(edited.updatedAt > updatedAt)
  assert.deepEqual(edited.published, source.published)
  assert.deepEqual(edited.draft, draft)
  const path = '/cards/' + id
  const rev = { updatedAt: edited.updatedAt }
  await reject('unpublished', () => admin.call(path + '/unpublish', rev, 400))
  const offline: CardTemplate = await admin.call(path + '/unpublish', rev)
  assert.ok(offline.updatedAt > edited.updatedAt)
  assert.equal(offline.version, source.version)
  assert.equal(offline.published, undefined)
  assert.equal(offline.publishedAt, undefined)
  const del = { updatedAt: offline.updatedAt }
  await reject('deleted', () => admin.call(path, del, 400, 'DELETE'))
  await admin.call(path, del, 200, 'DELETE')
  await env.reopenWorkspace()
  assert.equal(
    cards().some((c) => c.id === id),
    false,
  )
  assert.deepEqual(
    cards().find((c) => c.id === created.id),
    created,
  )
  assert.deepEqual(
    audit().map((e) => e.type),
    ['saved', 'saved', 'unpublished', 'deleted'].map((x) => 'config.cards.' + x),
  )
})

test('替换已发布卡片失败时两卡版本与客户快照保持不变，重试只发布一次并保留原模板草稿', async (t) => {
  const { env, cards, audit, reject } = await fixture(t)
  const { admin, guest } = env
  const previous = cards().find((c) => c.published?.capabilityId === 'logistics.query')!
  const candidate: CardTemplate = await admin.call('/cards', {
    id: 'logistics.new',
    draft: { ...previous.draft, theme: 'orange', name: '新物流卡片' },
  })
  const session: Session = await guest.call('/sessions', {}, 201)
  const ask = () => guest.call('/sessions/' + session.id + '/messages', { text: '查询 SC20260519 的物流' })
  const history = async () => {
    const state: State = await guest.call('/state')
    return state.sessions[0].messages.filter((m) => m.role === 'assistant').map((m) => m.card)
  }
  await ask()
  const [first] = await history()
  assert.equal(first?.theme, 'green')
  const publish = (status: number) =>
    admin.call('/cards/' + candidate.id + '/publish', { updatedAt: candidate.updatedAt }, status)
  await reject('published', () => publish(400))
  await ask()
  assert.deepEqual(await history(), [first, first])
  const prior = env.store.state.cards
  const snapshot = structuredClone(prior)
  const live: CardTemplate = await publish(200)
  assert.deepEqual(prior, snapshot)
  assert.notEqual(env.store.state.cards, prior)
  assert.equal(live.version, 1)
  assert.equal(live.publishedAt, live.updatedAt)
  assert.ok(live.updatedAt > candidate.updatedAt)
  await publish(400)
  await ask()
  await env.reopenWorkspace()
  const after = cards()
  assert.deepEqual(
    after.filter((c) => c.published?.capabilityId === 'logistics.query'),
    [live],
  )
  const retired = after.find((c) => c.id === previous.id)!
  assert.equal(retired.version, previous.version)
  assert.ok(retired.updatedAt > previous.updatedAt)
  assert.deepEqual(retired.draft, previous.draft)
  assert.equal(retired.published, undefined)
  assert.equal(retired.publishedAt, undefined)
  assert.deepEqual(await history(), [first, first, { ...first, theme: 'orange' }])
  assert.deepEqual(
    audit().map((e) => [e.type, e.data]),
    [
      ['config.cards.saved', { operator: 'admin', key: candidate.id, version: 0 }],
      ['config.cards.unpublished', { key: previous.id, operator: 'admin', replacedBy: candidate.id }],
      ['config.cards.published', { operator: 'admin', key: candidate.id, version: 1 }],
    ],
  )
})
