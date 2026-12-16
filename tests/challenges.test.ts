import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { reviewReports } from '../server/reviewReports.ts'
import type { ChallengeHub, Dispatch, Mission, ReviewerReport, TurnRef } from '../challenges.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const base = '/challenges'
const userId = async (client: Client): Promise<string> => (await client.call('/auth/me')).user.id
const hub = async (client: Client): Promise<ChallengeHub> => client.call(base)
const packet = (assignees: string[], turns: TurnRef[], copies: 1 | 2 = 1): Dispatch => ({
  assignees,
  turns,
  copies,
  requestId: randomUUID(),
  title: '盲评测试',
})
const pass = (itemId: string) => ({ itemId, verdict: 'pass' })
const fail = (itemId: string) => ({ itemId, verdict: 'fail', issue: 'intent', note: '评审私密备注' })
async function inputs(client: Client, n: number, attachment = false) {
  const { id: sessionId } = await client.call('/sessions', {}, 201)
  for (let i = 0; i < n; i++)
    await client.call('/sessions/' + sessionId + '/messages', {
      text: '你好 ' + i,
      attachments: attachment
        ? [{ name: '证据.txt', mime: 'text/plain', url: 'data:text/plain;base64,YQ==' }]
        : [],
    })
  const state: State = await client.call('/state')
  return state.sessions
    .find((s) => s.id === sessionId)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => ({ sessionId, messageId: m.id }))
}

test('分发幂等、顺序均分、多角色盲评，未齐票时汇总及详情都不暴露结论', async (t) => {
  const { admin, account, guest, reopenWorkspace, browser } = await environment(t)
  const operator = await account('operator'),
    agent = await account('agent'),
    customer = await account('customer')
  const [a, b, c] = await Promise.all([admin, operator, agent].map(userId))
  const input = packet([a, b, c], await inputs(guest, 4), 2)
  const before: State = await admin.call('/state')
  await browser().call(base, undefined, 401)
  for (const client of [guest, customer]) {
    await client.call(base, undefined, 403)
    await client.call(base, input, 403)
  }
  assert.deepEqual(
    (await hub(operator)).staff.map((s) => s.id),
    [a, b, c],
  )
  assert.deepEqual(await hub(agent), { staff: [], missions: [] })
  await agent.call(base, input, 403)
  const [first, again]: Mission[] = await Promise.all([
    operator.call(base, input),
    operator.call(base, input),
  ])
  assert.deepEqual(again, first)
  assert.deepEqual(
    first.items.map((i) => i.assigned),
    [
      [a, b],
      [c, a],
      [b, c],
      [a, b],
    ],
  )
  assert.equal(first.mine, 3)
  assert.equal((await hub(admin)).missions.length, 1)
  await operator.call(base, { ...input, title: '不同内容' }, 409)
  const path = base + '/' + first.id
  const [q1, q2] = first.items.map((item) => item.id)
  const assigned: Mission = await agent.call(path)
  assert.deepEqual(
    assigned.items.map((q) => q.ordinal),
    [2, 3],
  )
  assert.deepEqual(
    assigned.items.map((q) => q.assigned),
    [[c], [c]],
  )
  assert.equal(assigned.total, 2)
  await agent.call(path + '/vote', fail(q1), 403)
  for (const action of ['close', 'reassign', 'resolve']) await agent.call(path + '/' + action, {}, 403)
  const waiting: Mission = await admin.call(path + '/vote', fail(q1))
  assert.equal(waiting.points, 0)
  assert.equal(waiting.done, 1)
  assert.deepEqual(waiting.items[0].votes[0].by, a)
  await admin.call(path + '/vote', pass(q1), 409)
  assert.deepEqual(await admin.call(path + '/vote', fail(q1)), waiting)
  const blind: Mission = await operator.call(path)
  assert.deepEqual(blind.items[0].votes, [])
  assert.deepEqual(blind.items[0].submitted, [a])
  assert.equal(blind.items[0].result, undefined)
  assert.equal(blind.failed + blind.disputed + blind.decided + blind.points, 0)
  assert.ok(!JSON.stringify(blind).includes('评审私密备注'))
  await operator.call(path + '/resolve', pass(q1), 409)
  const conflict: Mission = await operator.call(path + '/vote', pass(q1))
  assert.equal(conflict.disputed, 1)
  assert.equal(conflict.items[0].votes.length, 2)
  assert.equal(conflict.points, 0)
  await operator.call(path + '/resolve', { itemId: q1, verdict: 'unsure' }, 400)
  const resolved: Mission = await operator.call(path + '/resolve', fail(q1))
  assert.equal(resolved.items[0].result?.by, b)
  assert.deepEqual(await operator.call(path + '/resolve', fail(q1)), resolved)
  await admin.call(path + '/resolve', pass(q1), 409)
  assert.deepEqual([resolved.decided, resolved.disputed, resolved.failed, resolved.points], [1, 0, 1, 0])
  assert.equal((await hub(admin)).missions[0].points, 10)
  await agent.call(path + '/vote', fail(q2))
  const blindManager: Mission = await operator.call(path)
  assert.deepEqual(blindManager.items[1].votes, [])
  const split: Mission = await admin.call(path + '/vote', {
    ...fail(q2),
    issue: 'answer',
    note: '另一条私密意见',
  })
  assert.equal(split.items[1].disputed, true)
  assert.equal(split.items[1].result, undefined)
  assert.equal(split.points, 10)
  const ruled: Mission = await operator.call(path + '/resolve', fail(q2))
  assert.equal(ruled.items[1].result?.origin, 'manual')
  assert.deepEqual(await operator.call(path + '/resolve', fail(q2)), ruled)
  const scored: Mission = await agent.call(path)
  assert.equal(scored.points, 10)
  assert.equal(scored.items[0].result?.verdict, 'fail')
  assert.equal(scored.items[0].result?.origin, undefined)
  assert.equal(scored.items[0].votes.length, 1)
  assert.ok(!JSON.stringify(scored).includes('另一条私密意见'))
  assert.equal((await hub(admin)).missions[0].points, 10)
  assert.deepEqual(await admin.call('/state'), before)
  await reopenWorkspace()
  assert.deepEqual(await agent.call(path), scored)
  assert.deepEqual(await operator.call(base, input), await operator.call(path))
  assert.equal((await hub(admin)).missions[0].points, 10)
})

test('拒绝伪造或仍在生成的题，冻结原始内容，附件仅保留授权下载引用', async (t) => {
  const { admin, store, guest, account } = await environment(t)
  const agent = await account('agent')
  const user = await userId(agent)
  const turns = await inputs(guest, 1, true)
  const original = store.getSession(turns[0].sessionId)!
  const reply = original.messages.find((m) => m.role === 'assistant')!
  reply.model = '模型内部标识'
  const input = packet([user], turns)
  await admin.call(base, { ...input, turns: [...turns, ...turns] }, 400)
  await admin.call(base, { ...input, turns: Array(51).fill(turns[0]) }, 400)
  await admin.call(base, { ...input, assignees: [user, user] }, 400)
  await admin.call(base, { ...input, copies: 2 }, 400)
  await admin.call(base, { ...input, assignees: [await userId(guest)] }, 400)
  await admin.call(base, { ...input, turns: [{ ...turns[0], messageId: reply.id }] }, 409)
  await admin.call(base, { ...input, turns: [{ ...turns[0], text: '伪造' }] }, 400)
  reply.streaming = true
  await admin.call(base, input, 409)
  delete reply.streaming
  assert.equal((await hub(admin)).missions.length, 0)
  const mission: Mission = await admin.call(base, input)
  const path = base + '/' + mission.id
  const first = mission.items[0]
  assert.ok(!JSON.stringify(first).includes('模型内部标识'))
  assert.ok(!JSON.stringify(first).includes('base64'))
  const file = first.input.attachments![0]
  assert.equal(await (await agent.download(file.url)).text(), 'a')
  reply.text = '修改后的回复'
  assert.deepEqual((await admin.call(path)).items[0], first)
  await agent.call(path + '/vote', { itemId: first.id, verdict: 'fail' }, 400)
  await agent.call(path + '/vote', { ...fail(first.id), note: 'a'.repeat(301) }, 400)
  await agent.call(path + '/vote', { ...pass(first.id), by: await userId(admin) }, 400)
  const ambiguous: Mission = await agent.call(path + '/vote', { itemId: first.id, verdict: 'unsure' })
  assert.equal(ambiguous.disputed, 1)
  assert.equal(ambiguous.points, 0)
  await admin.call(path + '/resolve', pass(first.id))
  assert.equal((await agent.call(path)).points, 0)
})

test('转派事务不允许重复、只移动未交卷，停用用户可交接，终止后无法改判', async (t) => {
  const { admin, account, guest } = await environment(t)
  const operator = await account('operator'),
    agent = await account('agent'),
    other = await account('agent', '替补')
  const [a, b, c, d] = await Promise.all([admin, operator, agent, other].map(userId))
  const input = packet([a, b, c], await inputs(guest, 4), 2)
  const mission: Mission = await operator.call(base, input)
  const path = base + '/' + mission.id
  await other.call(path, undefined, 404)
  const [q1, q2, q3, q4] = mission.items.map((i) => i.id)
  // A->C can move q1 but would collide on q2. Even q1 must roll back.
  await admin.call(path + '/reassign', { from: a, to: c }, 409)
  assert.deepEqual(await operator.call(path), mission)
  await agent.call(path + '/vote', pass(q2))
  await admin.call('/auth/users/' + c, { enabled: false }, 200, 'PUT')
  await agent.call(path, undefined, 401)
  assert.ok(!(await hub(operator)).staff.some((s) => s.id === c))
  await operator.call(path + '/reassign', { from: a, to: c }, 409)
  await operator.call(base, { ...input, requestId: randomUUID() }, 409)
  const moved: Mission = await operator.call(path + '/reassign', { from: c, to: d })
  assert.deepEqual(
    moved.items.map((i) => i.assigned),
    [
      [a, b],
      [c, a],
      [b, d],
      [a, b],
    ],
  )
  assert.deepEqual(moved.items[1].submitted, [c])
  await operator.call(path + '/reassign', { from: c, to: a }, 409)
  assert.deepEqual(
    (await other.call(path)).items.map((i: { id: string }) => i.id),
    [q3],
  )
  await other.call(path + '/vote', pass(q3))
  await operator.call(path + '/vote', pass(q3))
  await admin.call(path + '/vote', fail(q1))
  await operator.call(path + '/vote', pass(q1))
  const closed: Mission = await operator.call(path + '/close', {})
  assert.equal(closed.closed, true)
  assert.equal(closed.disputed, 1)
  assert.equal(closed.points, 10)
  assert.deepEqual(await operator.call(path + '/close', {}), closed)
  await operator.call(path + '/vote', pass(q4), 409)
  await operator.call(path + '/resolve', pass(q1), 409)
  await operator.call(path + '/reassign', { from: b, to: d }, 409)
  assert.equal((await other.call(path)).points, 10)
})

test('挑战轻量推送仅通知管理者和相关坐席，重复操作不重复发，普通消息继续正常推送', async (t) => {
  const { admin, account, guest } = await environment(t)
  const agent = await account('agent'),
    substitute = await account('agent', '替补'),
    unrelated = await account('agent', '无关')
  const [from, to] = await Promise.all([agent, substitute].map(userId))
  const turns = await inputs(guest, 1)
  const input = packet([from], turns)
  await new Promise((r) => setTimeout(r, 70))
  const streams = await Promise.all(
    [admin, agent, substitute, unrelated, guest].map((client) => client.events()),
  )
  const notice = async (...indices: number[]) => {
    for (const i of indices) assert.deepEqual(await streams[i].read(), { type: 'challenges', data: {} })
  }
  try {
    for (const stream of streams) assert.equal((await stream.read()).type, 'snapshot')
    const m: Mission = await admin.call(base, input)
    const path = base + '/' + m.id,
      itemId = m.items[0].id
    await notice(0, 1)
    await admin.call(base, input)
    await admin.call(path + '/reassign', { from, to })
    await notice(0, 1, 2)
    assert.deepEqual(await hub(agent), { staff: [], missions: [] })
    await agent.call(path + '/vote', pass(itemId), 403)
    const unsure = { itemId, verdict: 'unsure' }
    await substitute.call(path + '/vote', unsure)
    await notice(0, 2)
    await substitute.call(path + '/vote', unsure)
    await admin.call(path + '/resolve', pass(itemId))
    await notice(0, 2)
    await admin.call(path + '/close', {})
    await notice(0, 2)
    await admin.call(path + '/close', {})
    await guest.call('/sessions/' + turns[0].sessionId + '/messages', { text: '继续' })
    for (const stream of streams) assert.equal((await stream.read()).type, 'patch')
  } finally {
    await Promise.all(streams.map((s) => s.cancel()))
  }
})

test('租户隔离，绑定租户的附件链接，停用和恢复后保留裁决与积分', async (t) => {
  const { admin, browser, guest } = await environment(t)
  const slug = 'review',
    password = credential()
  await admin.call('/tenants', { slug, name: '质检', password }, 201)
  const manager = browser(false, slug),
    visitor = browser(true, slug)
  const login = async () => manager.call('/auth/login', { name: 'admin', password })
  const { user } = await login()
  await visitor.call('/auth/guest', {})
  const input = packet([user.id], await inputs(visitor, 1, true))
  const here = await inputs(guest, 1)
  await admin.call(base, { ...input, turns: here }, 409)
  await manager.call(base, { ...input, turns: here }, 409)
  const m: Mission = await manager.call(base, input)
  const path = base + '/' + m.id,
    question = m.items[0]
  assert.equal((await hub(admin)).missions.length, 0)
  await admin.call(path, undefined, 404)
  await manager.call(path + '/vote', pass(question.id))
  await manager.call(path + '/resolve', pass(question.id), 409)
  const url = question.input.attachments![0].url
  assert.ok(url.startsWith('/t/review/api/'))
  assert.equal(await (await manager.download(url)).text(), 'a')
  assert.equal((await admin.download(url)).status, 401)
  await admin.call('/tenants/' + slug, { enabled: false }, 200, 'PATCH')
  await manager.call(path, undefined, 404)
  await admin.call('/tenants/' + slug, { enabled: true }, 200, 'PATCH')
  await manager.call(path, undefined, 401)
  await login()
  const after = await manager.call(path)
  assert.equal(after.points, 10)
  assert.equal(after.decided, 1)
  assert.deepEqual(await manager.call(base, input), after)
})

const stats = (actor: Client, query = ''): Promise<ReviewerReport> => actor.call(base + '/stats' + query)

test('统计只对有任务的评审计数，单题筛选也不泄露首票，坐席不能查询同伴或租户容量', async (t) => {
  const { admin, account, guest, reopenWorkspace } = await environment(t)
  const agent = await account('agent'),
    operator = await account('operator'),
    idle = await account('agent', '待命')
  const [a, b, c] = await Promise.all([agent, operator, idle].map(userId))
  const turns = await inputs(guest, 1)
  const packet1 = packet([a, b], turns, 2)
  const m: Mission = await admin.call(base, packet1)
  const path = base + '/' + m.id
  const filter = '?missionId=' + m.id + '&reviewerId=' + a
  const itemId = m.items[0].id
  assert.equal(m.items[0].earned, undefined)
  await guest.call(base + '/stats', undefined, 403)
  await agent.call(base + '/stats?reviewerId=' + c, undefined, 403)
  await admin.call(base + '/stats?days=2', undefined, 400)
  await admin.call(base + '/stats?missionId=bogus', undefined, 400)
  await admin.call(base + '/stats?reviewerId=' + a + '&reviewerId=' + b, undefined, 400)
  assert.deepEqual((await stats(idle, '?missionId=' + m.id)).reviewers, [])
  assert.equal((await stats(idle)).capacity, undefined)
  assert.deepEqual((await stats(admin)).reviewers.map((r) => r.id).sort(), [a, b].sort())
  // A new request UUID must not bypass duplicate open-round checks.
  await admin.call(base, { ...packet1, requestId: randomUUID() }, 409)
  assert.equal((await stats(operator)).capacity?.questions, 1)
  const mine = fail(itemId)
  for (const activeMs of [0, -1, 1.5, 3600001, '300', null]) {
    await agent.call(path + '/vote', { ...mine, activeMs }, 400)
  }
  const sent: Mission = await agent.call(path + '/vote', { ...mine, activeMs: 2410 })
  assert.equal(sent.items[0].earned, 0)
  assert.deepEqual(await agent.call(path + '/vote', { ...mine, activeMs: 9820 }), sent)
  const hidden = await stats(operator, filter)
  const row = hidden.reviewers[0]
  assert.equal(row.lastAt, sent.items[0].votes[0].at)
  assert.deepEqual([row.timed, row.activeMs, row.submitted, row.sealed, row.assigned], [1, 2410, 1, 1, 1])
  assert.deepEqual(
    [
      row.pass,
      row.fail,
      row.unsure,
      row.disputed,
      row.solo,
      row.paired,
      row.agreed,
      row.adjudicated,
      row.upheld,
      row.points,
    ],
    Array(10).fill(0),
  )
  assert.deepEqual(hidden.byMission, [{ ...row, id: m.id }])
  assert.ok(!JSON.stringify(hidden).includes('评审私密备注'))
  const second = { ...mine, issue: 'answer', activeMs: 3600000 }
  await operator.call(path + '/vote', second)
  const split = (await stats(admin)).reviewers
  for (const r of split) {
    assert.deepEqual(
      [r.fail, r.paired, r.agreed, r.disputed, r.sealed, r.upheld, r.points],
      [1, 1, 0, 1, 0, 0, 0],
    )
  }
  await admin.call(path + '/resolve', { ...mine, activeMs: 1 }, 400)
  const ruled = await admin.call(path + '/resolve', mine)
  assert.equal(ruled.items[0].earned, undefined)
  const mineAfter = await stats(agent)
  assert.equal(mineAfter.capacity, undefined)
  assert.deepEqual(
    mineAfter.reviewers.map((r) => r.id),
    [a],
  )
  assert.ok(!JSON.stringify(mineAfter).includes(b))
  const agreed = mineAfter.reviewers[0]
  assert.deepEqual([agreed.adjudicated, agreed.upheld, agreed.points], [1, 1, 10])
  assert.equal((await agent.call(path)).items[0].earned, 10)
  const lost = (await stats(operator, '?reviewerId=' + b)).reviewers[0]
  assert.deepEqual([lost.adjudicated, lost.upheld, lost.points, lost.activeMs], [1, 0, 0, 3600000])
  assert.equal((await operator.call(path)).items[0].earned, 0)
  await reopenWorkspace()
  assert.deepEqual(await stats(agent), mineAfter)
  assert.deepEqual((await stats(admin, filter)).reviewers, [agreed])
})

test('按分发时间滚动筛选、转派和终止均按当前归属；旧票无用时，单评和本人裁决不计第三方复核', async (t) => {
  const { admin, account, guest } = await environment(t)
  const agent = await account('agent'),
    op = await account('operator')
  const [a, b, c] = await Promise.all([agent, op, admin].map(userId))
  const turns = await inputs(guest, 4)
  const past = Date.now() - 2 * 86400000
  const clock = t.mock.method(Date, 'now', () => past)
  const old: Mission = await admin.call(base, packet([a], turns.slice(0, 2)))
  clock.mock.restore()
  await agent.call(base + '/' + old.id + '/vote', pass(old.items[0].id))
  await admin.call(base + '/' + old.id + '/reassign', { from: a, to: c })
  const oldRows = await stats(op, '?missionId=' + old.id)
  const solo = oldRows.reviewers.find((r) => r.id === a)!
  assert.deepEqual(
    [solo.assigned, solo.solo, solo.paired, solo.agreed, solo.timed, solo.activeMs, solo.points],
    [1, 1, 0, 0, 0, 0, 10],
  )
  assert.equal(oldRows.reviewers.find((r) => r.id === c)?.pending, 1)
  await admin.call(base + '/' + old.id + '/close', {})
  const closed = (await stats(op, '?reviewerId=' + c)).reviewers[0]
  assert.deepEqual([closed.pending, closed.cancelled, closed.submitted], [0, 1, 0])
  const current: Mission = await op.call(base, packet([a, b], turns, 2))
  const path = base + '/' + current.id
  const [shared, split, unclear, waiting] = current.items.map((i) => i.id)
  await agent.call(path + '/vote', { ...pass(shared), activeMs: 1 })
  await op.call(path + '/vote', pass(shared))
  await agent.call(path + '/vote', fail(split))
  await op.call(path + '/vote', pass(split))
  await op.call(path + '/resolve', pass(split))
  await agent.call(path + '/vote', { itemId: unclear, verdict: 'unsure' })
  await op.call(path + '/vote', pass(unclear))
  await admin.call(path + '/resolve', pass(unclear))
  await agent.call(path + '/vote', { itemId: waiting, verdict: 'unsure' })
  await admin.call(path + '/close', {})
  const recent = await stats(op, '?days=1&reviewerId=' + a)
  assert.deepEqual(
    recent.byMission?.map((row) => row.id),
    [current.id],
  )
  const r = recent.reviewers[0]
  assert.deepEqual(
    [r.assigned, r.solo, r.pass, r.fail, r.unsure, r.sealed, r.timed, r.activeMs],
    [4, 0, 1, 1, 1, 1, 1, 1],
  )
  assert.deepEqual([r.paired, r.agreed, r.disputed, r.adjudicated, r.upheld, r.points], [2, 1, 2, 0, 0, 10])
  const other = (await stats(op, '?reviewerId=' + b)).reviewers[0]
  assert.deepEqual(
    [other.paired, other.agreed, other.disputed, other.adjudicated, other.upheld, other.points],
    [2, 1, 2, 1, 1, 30],
  )
  assert.deepEqual([other.cancelled, other.pending], [1, 0])
  const all = await stats(admin, '?days=7&reviewerId=' + a)
  assert.deepEqual(
    all.byMission?.map((row) => row.id),
    [current.id, old.id],
  )
  assert.equal(all.reviewers[0].points, 20)
  assert.equal((await stats(admin, '?days=1&missionId=' + old.id)).reviewers.length, 0)
})

test('统计冷读可中途完成写入，按最新代次汇总；请求取消和关闭后不触碰已释放的连接', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
   CREATE TABLE missions(id TEXT PRIMARY KEY, title TEXT, createdAt INTEGER, copies INTEGER, closed INTEGER);
   CREATE TABLE questions(id TEXT PRIMARY KEY, missionId TEXT, position INTEGER, disputed INTEGER, result TEXT);
   CREATE TABLE assignments(itemId TEXT, slot INTEGER, owner TEXT, vote TEXT);
   INSERT INTO missions VALUES ('m1','旧批次',1,1,0),('m2','新批次',2,1,0);
   INSERT INTO questions VALUES ('q1','m1',0,0,NULL),('q2','m2',0,0,NULL);
   INSERT INTO assignments VALUES ('q1',0,'owner',NULL),('q2',0,'owner',NULL);
 `)
  const reports = reviewReports(db)
  let now = 0
  // Force a yield after each batch independent of CPU speed.
  t.mock.method(performance, 'now', () => (now += 10))
  const start = () => reports.stats(0, undefined, 'owner', () => false)
  const pending = start()
  db.exec("UPDATE missions SET closed=1 WHERE id='m2'")
  reports.invalidate('m2')
  const next = await pending
  assert.deepEqual(
    next?.byMission?.map((r) => [r.id, r.pending, r.cancelled]),
    [
      ['m2', 0, 1],
      ['m1', 1, 0],
    ],
  )
  assert.deepEqual(await start(), next)
  let aborted = false
  const cancelled = reports.stats(0, undefined, undefined, () => aborted)
  aborted = true
  assert.equal(await cancelled, undefined)
  const final = start()
  reports.close()
  db.close()
  assert.equal(await final, undefined)
})

test('统计冷热缓存还原一致的全量与个人列表，转派后按最新归属投影', async (t) => {
  const { admin, account, guest, reopenWorkspace } = await environment(t)
  const agent = await account('agent'),
    peer = await account('operator')
  const [a, b, c] = await Promise.all([agent, peer, admin].map(userId))
  const mission: Mission = await admin.call(base, packet([a, b, c], await inputs(guest, 3), 2))
  const path = base + '/' + mission.id
  await agent.call(path + '/vote', fail(mission.items[0].id))
  await peer.call(path + '/vote', pass(mission.items[0].id))
  await admin.call(path + '/resolve', fail(mission.items[0].id))
  await peer.call(path + '/vote', pass(mission.items[2].id))
  await admin.call(path + '/vote', pass(mission.items[1].id))
  const list = () => Promise.all([admin, peer, agent].map(hub))
  const prior = await list()
  const first = await stats(admin)
  assert.deepEqual(await list(), prior)
  assert.equal((await stats(agent)).reviewers[0].points, 10)
  await admin.call(path + '/reassign', { from: c, to: a })
  const updated = await list()
  assert.notDeepEqual(updated, prior)
  const after = await stats(admin)
  assert.notDeepEqual(after, first)
  await reopenWorkspace()
  assert.deepEqual(await list(), updated)
  assert.deepEqual(await stats(admin), after)
})
