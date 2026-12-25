import { defaultClarification } from '../clarification.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import { buildTurns, turnStatus } from '../turns.ts'
import { voiceHistory } from '../server/voiceRouting.ts'
import type { SimDevice } from '../sim.ts'
import type { State } from '../shared.ts'

test('低置信不会触发预读、撤单或模型。候选文本不落库，转写与意图分数互不替代', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const text = '查订单 SC20260519'
  const recognition = { confidence: 0.55, alternatives: [{ text: '绝不能存的备选 SC20260518' }] }
  const send = (body: object) => admin.call(path + '/messages', body)
  assert.equal((await admin.call(path + '/partial', { text, recognition })).intent, null)
  await admin.call(path + '/partial', { text })
  const clientMessageId = randomUUID()
  await send({ text, recognition, clientMessageId })
  assert.ok((await send({ text, clientMessageId })).duplicate)
  let state: State = await admin.call('/state')
  const [row] = buildTurns(state)
  assert.equal(turnStatus(row), '待补充')
  assert.equal(row.input.caseInfo?.recognition?.decision, 'low')
  assert.ok(row.events.some((e) => e.type === 'asr.clarification'))
  assert.ok(row.input.caseInfo?.dispatch?.calls?.some((c) => c.outcome === 'discarded'))
  assert.equal(row.intents.length, 0)
  assert.match(row.responses[0].text, /没有听清/)
  assert.equal(state.tasks.length, 0)
  assert.ok(!JSON.stringify(state).includes('绝不能存'))
  const { id: fork } = await admin.call(path + '/fork', { messageId: row.input.id }, 201)
  await send({ text: '取消订单 SC20260519' })
  await send({ text: '不要取消', recognition: { confidence: 0.3 } })
  await reopenWorkspace()
  state = await admin.call('/state')
  assert.equal(state.tasks.length, 1)
  assert.equal(state.tasks[0].status, 'waiting_approval')
  const session = state.sessions.find((s) => s.id === fork)!
  assert.equal(session.messages[0].caseInfo?.recognition?.decision, 'low')
  assert.deepEqual(voiceHistory(session, { engine: 'realtime', provider: 'openai' } as SimDevice), [])
  assert.ok(!JSON.stringify(state).includes('绝不能存'))
})
test('只有等价的只读计划可合并，订单冲突、否定、写入与多意图保守追问，明确重述后只执行一次', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id + '/messages'
  const text = '查订单 SC20260519'
  const send = (value: string, other: string) =>
    admin.call(path, { text: value, recognition: { confidence: 0.95, alternatives: [{ text: other }] } })
  await send(text, '查订单 SC20260518')
  await send(text, '不要查订单 SC20260519')
  await send('取消订单 SC20260519', '帮我取消订单 SC20260519')
  await send(text, '查订单 SC20260519 顺便查物流')
  const state: State = await admin.call('/state')
  assert.equal(state.tasks.length, 0)
  assert.deepEqual(
    buildTurns(state).map((t) => t.input.caseInfo?.recognition?.decision),
    Array(4).fill('conflict'),
  )
  await send(text, '请查订单 SC20260519')
  const confirmed: State = await admin.call('/state')
  assert.equal(buildTurns(confirmed)[0].input.caseInfo?.recognition?.decision, 'equivalent')
  assert.equal(confirmed.tasks.length, 1)
  assert.equal(confirmed.tasks[0].capabilityId, 'order.query')
  await admin.call(path, { text, recognition: { confidence: 1.01 } }, 400)
  await admin.call(path, { text, recognition: { alternatives: Array(4).fill({ text }) } }, 400)
  await admin.call(path, { text, recognition: { alternatives: [{ text: 'a'.repeat(501) }] } }, 400)
  await admin.call(path, { text })
  const old = buildTurns(await admin.call('/state'))[0]
  assert.equal(old.input.caseInfo?.recognition, undefined)
  assert.equal(old.jobs.length, 1)
})

test('同一智能体阈值、合并策略和意图追问进入实际对话。旧客户端保留、越权和过期修改拒绝', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = async () => ((await admin.call('/state')) as State).agents.find((a) => a.id === 'mia')!
  const base = await agent()
  const clarification = {
    ...defaultClarification,
    minConfidence: 0.9,
    mergeReads: false,
    low: '请换个安静的地方再说一次。',
    conflict: '请核对一下刚才的内容。',
    choice: '您更希望先办理哪件事？',
  }
  const next = { ...base, clarification }
  await operator.call('/agents', next, 403)
  await admin.call('/agents', { ...next, clarification: { ...clarification, low: '  ' } }, 400)
  await admin.call('/agents', { ...next, clarification: { ...clarification, minConfidence: 1.5 } }, 400)
  await admin.call('/agents', { ...next, previous: base })
  await admin.call('/agents', { ...next, previous: base }, 409)
  await operator.call('/agents', { ...base, description: '只更新介绍' })
  await reopenWorkspace()
  assert.deepEqual((await agent()).clarification, clarification)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const text = '查订单 SC20260519'
  const low = { text, recognition: { confidence: 0.82 } }
  assert.equal((await admin.call(path + '/partial', low)).intent, null)
  await admin.call(path + '/messages', low)
  await admin.call(path + '/messages', {
    text,
    recognition: { confidence: 0.91, alternatives: [{ text: '请查订单 SC20260519' }] },
  })
  await admin.call(path + '/messages', { text: '订单 SC20260519 取消或者申请退款' })
  const state: State = await admin.call('/state')
  assert.equal(state.tasks.length, 0)
  const turns = buildTurns(state)
  assert.deepEqual(
    turns.map((t) => t.responses[0].text),
    [clarification.choice, clarification.conflict, clarification.low],
  )
  assert.equal(turns[2].input.caseInfo?.recognition?.threshold, 0.9)
})
