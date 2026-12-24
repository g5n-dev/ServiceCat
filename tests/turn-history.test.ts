import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
import { defaultTopic } from '../topic.ts'
import { environment } from './httpFixture.ts'
import { forkSession } from '../server/sessionFork.ts'
import { seed } from '../server/seed.ts'

async function fixture(t: TestContext) {
  const env = await environment(t)
  const { call } = env.admin
  const { id } = await env.guest.call('/sessions', {}, 201)
  const read = () => env.store.getSession(id)!
  const send = async (text: string) => {
    await call('/sessions/' + id + '/messages', { text })
    return read().messages.findLast((m) => m.role === 'user')!.id
  }
  const fork = (messageId: string, source = id): Promise<Session> =>
    call('/sessions/' + source + '/fork', { messageId }, 201)
  return { env, send, fork, read }
}

test('自定义停止词被删除且重启后，原撤回边界仍在，提前截断则保留待补槽', async (t) => {
  const { env, send, fork } = await fixture(t)
  env.store.state.interruption.stops.push('这事先放一放')
  const early = await send('取消订单')
  const stop = await send('这事先放一放')
  await env.reopenWorkspace()
  env.store.state.interruption.stops = []
  env.store.state.events.length = 0
  assert.equal((await fork(early)).intents[0].status, 'missing')
  const branch = await fork(stop)
  assert.equal(branch.intents[0].status, 'cancelled')
  assert.equal(branch.intents[0].contextClosed, true)
  assert.equal(branch.messages[0].caseInfo, undefined)
  assert.ok(branch.messages[0].intentChange?.policyVersion)
  const nested = await fork(branch.messages.at(-2)!.id, branch.id)
  assert.equal(nested.intents[0].status, 'cancelled')
  await env.admin.call('/sessions/' + nested.id + '/messages', { text: 'SC20260518' })
  assert.deepEqual(
    env.store.state.tasks.map((job) => job.capabilityId),
    ['order.query'],
  )
})

test('普通输入改成停止词不应改写历史，旧版消息按兼容路径重建', async (t) => {
  const { env, send, fork, read } = await fixture(t)
  await send('取消订单')
  const question = '营业时间'
  const id = await send(question)
  env.store.state.interruption.stops.push(question)
  const branch = await fork(id)
  assert.equal(branch.intents[0].status, 'missing')
  assert.ok(!branch.intents[0].contextClosed)
  const legacy = structuredClone(read())
  for (const message of legacy.messages) delete message.intentChange
  const old = forkSession(env.store.state, legacy, { messageId: id }, env.store.state.tasks)
  assert.equal(old.intents[0].status, 'cancelled')
})

test('关闭原话题后停用话题策略，历史分支仍保留原话题边界', async (t) => {
  const { env, send, fork, read } = await fixture(t)
  const agent = env.store.state.agents[0]
  agent.topic = { ...defaultTopic, enabled: true, roots: ['order.query', 'logistics.query'] }
  const first = await send('查询订单')
  const switched = await send('换个话题，查物流')
  assert.equal(read().intents[0].topicClosed, true)
  agent.topic.enabled = false
  const early = await fork(first)
  assert.ok(!early.intents[0].topicClosed)
  assert.equal(early.intents[0].status, 'missing')
  const branch = await fork(switched)
  assert.equal(branch.intents[0].topicClosed, true)
  assert.equal(branch.intents[0].contextClosed, true)
  assert.equal(branch.intents[0].status, 'cancelled')
  assert.equal(branch.intents.at(-1)?.status, 'missing')
})

test('竞争意图只记录已关闭的待补槽，嵌套分支重映射所有引用', async (t) => {
  const { send, fork, read, env } = await fixture(t)
  await send('取消订单和退款')
  const selected = await send('取消订单 SC20260518')
  const originalIds = read()
    .intents.slice(0, 2)
    .map((i) => i.id)
  const branch = await fork(selected)
  const check = (s: Session) => {
    const row = s.messages.findLast((m) => m.role === 'user')!
    assert.deepEqual(new Set(row.intentChange?.closed), new Set(s.intents.slice(0, 2).map((i) => i.id)))
    assert.ok(!JSON.stringify(row.intentChange).includes(originalIds[0]))
    assert.ok(s.intents.slice(0, 2).every((i) => i.status === 'cancelled'))
    assert.ok(!s.intents.some((i) => i.contextClosed))
  }
  check(branch)
  const nested = await fork(branch.messages.findLast((m) => m.role === 'user')!.id, branch.id)
  check(nested)
  assert.equal(env.store.state.tasks.length, 1)
  const state = await env.guest.call('/state')
  assert.equal(state.sessions[0].id, read().id)
  assert.ok(!JSON.stringify(state).includes('intentChange'))
})

test('定向撤回只关闭对应意图，历史记录不因后设停止词而清空其他待补槽', async (t) => {
  const { env, send, fork } = await fixture(t)
  await send('取消订单和退款')
  const text = "don't cancel my order"
  const stop = await send(text)
  env.store.state.interruption.stops.push(text)
  const branch = await fork(stop)
  const intents = branch.intents
  assert.equal(intents.find((i) => i.type === 'order.cancel')?.status, 'cancelled')
  assert.equal(intents.find((i) => i.type === 'order.refund')?.status, 'missing')
  const change = branch.messages.findLast((m) => m.role === 'user')!.intentChange!
  assert.deepEqual(change.closed, [intents.find((i) => i.type === 'order.cancel')!.id])
  assert.ok(!change.boundary)
})

test('演示会话分叉只继承缺少消息编号的旧意图，不把撤销的语音草稿挂到末轮', () => {
  const state = seed(true)
  const source = state.sessions.find((s) => s.demo && s.intents[0]?.status === 'completed')!
  const [legacy] = source.intents
  assert.equal(legacy.messageId, undefined)
  source.intents.push({ ...legacy, id: 'withdrawn', type: 'unknown', status: 'cancelled' })
  const messageId = source.messages.findLast((m) => m.role === 'user')!.id
  const branch = forkSession(state, source, { messageId }, state.tasks)
  const last = branch.messages.findLast((m) => m.role === 'user')!
  const inherited = branch.intents.filter((i) => i.messageId === last.id)
  assert.deepEqual(
    inherited.map((i) => [i.type, i.status]),
    [[legacy.type, 'completed']],
  )
})
