import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { reviewLimits, type Dispatch, type Mission } from '../challenges.ts'
import { challengeLimits } from '../server/challengeLimits.ts'
import { createChallenges } from '../server/challenges.ts'
import { openStore } from '../server/store.ts'
import { environment } from './httpFixture.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-challenge-limits-'))
  const store = openStore(dir, false)
  const service = createChallenges(dir, 'default', store, () => [])
  const db = new DatabaseSync(join(dir, 'challenges.sqlite'))
  t.after(() => {
    db.close()
    service.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return db
}

test('同一批未结算评审按每轮实际分配去重，换名、重排和重启不绕过，转派、终止、完成后可重评', async (t) => {
  const { admin, guest, account, store, reopenWorkspace } = await environment(t)
  const agent = await account('agent')
  const self = (await admin.call('/auth/me')).user.id
  const other = (await agent.call('/auth/me')).user.id
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  for (const text of ['你好', '谢谢']) await guest.call('/sessions/' + sessionId + '/messages', { text })
  const turns = store
    .getSession(sessionId)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => ({ sessionId, messageId: m.id }))
  assert.equal(turns.length, 2)
  const input: Dispatch = { requestId: randomUUID(), assignees: [self], turns, copies: 1, title: '第一轮' }
  const first: Mission = await admin.call('/challenges', input)
  const stats = async () => (await admin.call('/challenges/stats')).capacity
  const before = await stats()
  assert.equal(before.missions, 1)
  assert.equal(before.questions, 2)
  assert.ok(before.bytes > 0)
  await reopenWorkspace()
  assert.deepEqual(await admin.call('/challenges', input), first)
  const retry = () => ({ ...input, requestId: randomUUID(), title: '再次分发', turns: [...turns].reverse() })
  assert.match((await admin.call('/challenges', retry(), 409)).error, /相同轮次/)
  assert.deepEqual(await stats(), before)
  await admin.call('/challenges/' + first.id + '/reassign', { from: self, to: other })
  await admin.call('/challenges', { ...retry(), assignees: [other] }, 409)
  const second: Mission = await admin.call('/challenges', retry())
  for (const item of second.items) {
    await admin.call('/challenges', retry(), 409)
    await admin.call('/challenges/' + second.id + '/vote', { itemId: item.id, verdict: 'pass' })
  }
  const third: Mission = await admin.call('/challenges', retry())
  await admin.call('/challenges/' + third.id + '/close', {})
  await admin.call('/challenges', retry())
  assert.equal((await stats()).missions, 4)
})

test('原三表独立连接也校验主键、快照、来源、分配及投票，UTF-8 用量只计算题干', (t) => {
  const db = fixture(t)
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
  assert.deepEqual(
    names.map((r) => r.name),
    ['assignments', 'missions', 'questions'],
  )
  const mission = randomUUID(),
    id = randomUUID(),
    owner = randomUUID(),
    peer = randomUUID()
  const add = db.prepare(
    'INSERT INTO missions(id,title,creator,requestId,digest,copies,createdAt) VALUES(?,?,?,?,?,1,?)',
  )
  const insert = (id: string | null, title = '正式挑战') =>
    add.run(id, title, owner, randomUUID(), 'a'.repeat(64), Date.now())
  for (const key of [null, '', 'a/b', randomUUID() + '\0']) assert.throws(() => insert(key))
  for (const title of ['\t ', '重'.repeat(81), 'a\0b']) assert.throws(() => insert(mission, title))
  insert(mission)
  const snapshot = {
    id,
    sessionId: 'session-1',
    messageId: 'message-1',
    ordinal: 1,
    input: { id: 'message-1', role: 'user', createdAt: Date.now(), text: '你好！🐈' },
    responses: [],
    intents: [],
  }
  const body = JSON.stringify(snapshot)
  const q = db.prepare('INSERT INTO questions(id,missionId,position,body) VALUES(?,?,?,?)')
  for (const raw of [
    '{',
    '{}',
    JSON.stringify({ ...snapshot, id: randomUUID() }),
    JSON.stringify({ ...snapshot, sessionId: './x/' }),
  ])
    assert.throws(() => q.run(id, mission, 0, raw))
  for (const pos of [-1, 0.5, 50]) assert.throws(() => q.run(id, mission, pos, body))
  q.run(id, mission, 0, body)
  const second = randomUUID()
  assert.throws(() => q.run(second, mission, 1, JSON.stringify({ ...snapshot, id: second })), /重复/)
  assert.throws(() => db.exec("UPDATE questions SET body='{}'"))
  const assign = db.prepare('INSERT INTO assignments(itemId,owner,slot) VALUES(?,?,?)')
  for (const seat of [-1, 0.5, 1]) assert.throws(() => assign.run(id, owner, seat))
  assert.throws(() => assign.run(id, 'bad-key', 0))
  assign.run(id, owner, 0)
  const vote = { verdict: 'pass', by: owner, at: Date.now(), activeMs: 3 }
  const save = db.prepare('UPDATE assignments SET vote=? WHERE itemId=?')
  const decide = db.prepare('UPDATE questions SET result=? WHERE id=?')
  assert.throws(() => decide.run(JSON.stringify(vote), id))
  for (const patch of [
    { by: peer },
    { activeMs: 0 },
    { activeMs: 3600001 },
    { activeMs: 1.2 },
    { verdict: 'fail' },
    { issue: 'other' },
    { note: '越'.repeat(301) },
    { origin: 'manual' },
    { at: -1 },
  ]) {
    assert.throws(() => save.run(JSON.stringify({ ...vote, ...patch }), id))
  }
  save.run(JSON.stringify(vote), id)
  assert.throws(() => db.prepare('UPDATE assignments SET owner=?').run(peer))
  assert.throws(() => save.run(null, id))
  assert.throws(() => decide.run(JSON.stringify({ ...vote, by: peer }), id))
  decide.run(JSON.stringify(vote), id)
  assert.throws(() => decide.run(null, id))
  assert.deepEqual(
    { ...challengeLimits(db).capacity() },
    { missions: 1, questions: 1, bytes: Buffer.byteLength(body) },
  )
})

test('旧库不回填或删除，保留重复来源和不可解析记录，容量达到上限时仍允许终止', (t) => {
  const original = fixture(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const row of original.prepare("SELECT sql FROM sqlite_master WHERE type='table'").all())
    db.exec(String(row.sql))
  const creator = randomUUID()
  const input: Dispatch = {
    title: '评审',
    requestId: randomUUID(),
    copies: 1,
    turns: [{ sessionId: 'x', messageId: 'y' }],
    assignees: [creator],
  }
  const item = { id: randomUUID(), body: '{}' }
  // Seed the pre-guard schema with historical records without allocating 128 MiB.
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${reviewLimits.missions - 1})
    INSERT INTO missions SELECT 'm'||i,'历史','u','r'||i,'d',1,1,0 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${reviewLimits.questions - 1})
    INSERT INTO questions SELECT 'q'||i,'m'||(1+i/50),i%50,CASE WHEN i=1 THEN '坏' ELSE '{"sessionId":"x","messageId":"y"}' END,NULL,0 FROM n;`)
  const guard = challengeLimits(db)
  const before = guard.capacity()
  assert.equal(before.questions, reviewLimits.questions - 1)
  assert.equal(before.missions, reviewLimits.missions - 1)
  guard.check([item], input)
  assert.throws(() => guard.check([item, item], input), /题目数量/)
  const big = { ...item, body: 'a'.repeat(4 * 1024 * 1024 + 1) }
  assert.throws(() => guard.check([big], input), /内容过长/)
  const add = db.prepare("INSERT INTO missions VALUES(?,'测试',?,?,?,1,1,0)")
  add.run(randomUUID(), creator, randomUUID(), 'a'.repeat(64))
  assert.throws(() => guard.check([item], input), { status: 409, message: /挑战数量/ })
  assert.throws(() => add.run(randomUUID(), creator, randomUUID(), 'a'.repeat(64)), /挑战数量/)
  db.exec("UPDATE missions SET closed=1 WHERE id='m1'")
  assert.equal(guard.capacity().bytes, before.bytes)
  assert.equal(guard.capacity().questions, before.questions)
})

test('总字节额度与单批额度分别生效，拒绝后数据库用量不变', (t) => {
  const db = fixture(t)
  const limits = challengeLimits(db)
  const big = { id: randomUUID(), body: 'a'.repeat(4 * 1024 * 1024) }
  const input: Dispatch = {
    title: '评审',
    requestId: randomUUID(),
    copies: 1,
    turns: [{ sessionId: 'x', messageId: 'y' }],
    assignees: [randomUUID()],
  }
  assert.throws(() => limits.check(Array(33).fill(big), input), { status: 409, message: /快照容量/ })
  assert.throws(() => limits.check([big, big], input), { status: 409, message: /内容过长/ })
  assert.deepEqual({ ...limits.capacity() }, { missions: 0, questions: 0, bytes: 0 })
})
