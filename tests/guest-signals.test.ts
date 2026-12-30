import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { environment } from './httpFixture.ts'
import { buildTurns, turnStatus } from '../turns.ts'
import { orchestration } from '../turnOrchestration.ts'
import { eventDuration } from '../turnSignals.ts'
import { turnTimings } from '../web/turnView.ts'
import { guestProgress } from '../server/guestSignals.ts'
import type { Session } from '../shared.ts'

test('访客进度仅公开白名单分类，待审批按原消息更新，不转发内部推断或草稿', async (t) => {
  const { guest, admin, store } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id
  await guest.call(path + '/messages', { text: '取消订单 SC20260518' })
  const view = async () => ((await guest.call('/state')).sessions[0] as Session).messages
  const [input, reply] = await view()
  assert.deepEqual(input.voiceProgress, [{ label: '取消订单', stage: '待审批' }])
  assert.equal(input.caseInfo, undefined)
  assert.equal(reply.voiceReplyTo, input.id)
  assert.equal(reply.turnId, undefined)
  const session = structuredClone(store.getSession(id)!)
  const [intent] = session.intents
  session.intents = [
    { ...intent, type: 'private.category' },
    { ...intent, type: '__proto__' },
    { ...intent, status: 'provisional' },
    { ...intent, status: 'private.status' },
  ]
  assert.equal(guestProgress(session)(input), undefined)
  const job = store.state.tasks[0]
  await admin.call('/tasks/' + job.id + '/approve', {})
  assert.deepEqual((await view())[0].voiceProgress, [{ label: '取消订单', stage: '已完成' }])
})

test('访客播放仅记录本会话答复，按原轮追溯，终态去重，手动重听与自动播放独立限量', async (t) => {
  const { guest, admin, store, account } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id
  for (const text of ['查订单 SC20260519', '查物流 SC20260519'])
    await guest.call(path + '/messages', { text })
  const session = store.getSession(id)!
  const [input, reply] = session.messages
  const route = path + '/playback'
  const other = await account('customer')
  const event = { messageId: reply.id, attemptId: randomUUID(), manual: false, phase: 'playing' }
  const receipts = () => store.state.events.filter((e) => e.type === 'voice.playback')
  await admin.call(route, event, 403)
  await other.call(route, event, 403)
  await guest.call(route, { ...event, turnId: input.id }, 400)
  await guest.call(route, { ...event, messageId: input.id })
  assert.equal(receipts().length, 0)
  const snapshot = JSON.stringify(session)
  for (const phase of ['playing', 'playing', 'interrupted', 'ended', 'playing'])
    await guest.call(route, { ...event, phase })
  await guest.call(route, { ...event, attemptId: randomUUID() })
  assert.deepEqual(
    receipts().map((e) => e.data.phase),
    ['playing', 'interrupted'],
  )
  for (let i = 0; i < 7; i++) {
    const replay = { ...event, manual: true, attemptId: randomUUID() }
    for (const phase of ['ended', 'playing']) await guest.call(route, { ...replay, phase })
  }
  assert.equal(receipts().length, 7)
  assert.equal(JSON.stringify(session), snapshot)
  const [last, first] = buildTurns(store.state)
  assert.ok(receipts().every((e) => e.traceId === first.traceId && e.data.turnId === input.id))
  assert.equal(
    last.events.some((e) => e.type === 'voice.playback'),
    false,
  )
  assert.equal((await guest.call('/state')).events, undefined)
  await guest.call(path + '/end', {})
  await guest.call(route, { ...event, messageId: last.responses[0].id })
  assert.equal(receipts().length, 7)
})

test('跨轮重听保留合成记录，不计入原轮异常或耗时，旧版与自动播报仍计入', async (t) => {
  const { guest, admin, store, account } = await environment(t)
  let fail = false
  const server = createServer((req, res) => {
    req.resume()
    if (fail) return res.writeHead(503).end()
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.from([1, 2, 3]))
  }).listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port
  await admin.call('/models', { name: '语音', model: 'tts', kind: 'tts', provider: 'openai', baseUrl }, 201)
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  for (const text of ['查订单 SC20260519', '查物流 SC20260519'])
    await guest.call('/sessions/' + id + '/messages', { text })
  const [input, reply, next] = store.getSession(id)!.messages
  const legacy = { sessionId: id, messageId: reply.id, text: reply.text }
  const replay = { ...legacy, manual: true, attemptId: randomUUID(), turnId: next.id }
  const route = '/models/speech'
  await (await account('customer')).call(route, replay, 403)
  await guest.call(route, { ...replay, messageId: input.id, text: input.text }, 400)
  await guest.call(route, { ...replay, text: '错误的内容' }, 400)
  await guest.call(route, { ...replay, manual: 'true' }, 400)
  assert.equal((await guest.request(route, replay)).status, 200)
  fail = true
  assert.equal((await admin.request(route, { ...replay, attemptId: randomUUID() })).ok, false)
  const [last, first] = buildTurns(store.state)
  const events = first.events.filter((e) => e.type.startsWith('tts.'))
  assert.deepEqual(
    events.map((e) => e.type),
    ['tts.completed', 'tts.failed'],
  )
  assert.ok(
    events.every(
      (e) => e.data.manual === true && e.data.turnId === input.id && e.data.messageId === reply.id,
    ),
  )
  assert.equal(events[0].data.attemptId, replay.attemptId)
  assert.ok(!last.events.some((e) => e.type.startsWith('tts.')))
  assert.equal(turnStatus(first), '已回复')
  assert.notEqual(orchestration(first).kind, 'failed')
  assert.equal(eventDuration(first, 'tts.completed'), undefined)
  assert.equal(turnTimings(first).find(([name]) => name === '合成耗时')?.[1], undefined)
  assert.equal((await guest.request(route, { ...legacy, manual: false, attemptId: randomUUID() })).ok, false)
  fail = false
  assert.equal((await guest.request(route, legacy)).status, 200)
  const [, automatic] = buildTurns(store.state)
  assert.equal(turnStatus(automatic), '异常')
  assert.equal(orchestration(automatic).kind, 'failed')
  assert.equal(eventDuration(automatic, 'tts.completed'), automatic.events.at(-1)?.data.latencyMs)
  assert.equal(
    turnTimings(automatic).find(([name]) => name === '合成耗时')?.[1],
    automatic.events.at(-1)?.data.latencyMs,
  )
})
