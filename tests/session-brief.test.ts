import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import { planTurn } from '../server/intent.ts'
import { candidates } from '../server/candidates.ts'
import { seed } from '../server/seed.ts'
import type { Session } from '../conversation.ts'

test('会话 · 带入的单号仅供查询，写入、换单和改口不会默认使用；分支可重设或继承', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const brief = { orderId: 'SC20260519', note: '仅内部查看' }
  const { id } = await call('/sessions', { agentId: 'mia', brief }, 201)
  const path = '/sessions/' + id
  const s = env.store.getSession(id)!
  await call(path + '/partial', { text: '查订单' })
  assert.equal(s.intents.at(-1)?.briefOrder, true)
  await call(path + '/messages', { text: '查订单' })
  assert.equal(s.intents.at(-1)?.status, 'completed')
  assert.equal(s.messages[0].caseInfo?.dispatch?.partial, 1)
  const first = s.messages[0].id
  const decision = await call(path + '/candidates', { text: '取消订单', brief: {} })
  assert.equal(decision.current[0].action, 'ask')
  assert.equal(decision.current[0].orderId, undefined)
  await call(path + '/messages', { text: '取消订单' })
  assert.equal(s.intents.at(-1)?.status, 'missing')
  assert.equal(env.store.state.tasks.length, 1)
  const fork = await call(path + '/fork', { messageId: first }, 201)
  assert.deepEqual(fork.brief, brief)
  assert.equal(
    (await call('/sessions/' + fork.id + '/candidates', { text: '取消订单', brief })).current[0].action,
    'ask',
  )
  const edited = await call(
    path + '/fork',
    { messageId: first, brief: { orderId: 'AC123', reviewAll: true } },
    201,
  )
  await call('/sessions/' + edited.id + '/messages', { text: '查订单' })
  const job = env.store.state.tasks[0]
  assert.equal(job.input.orderId, 'AC123')
  assert.equal(job.status, 'waiting_approval')
  assert.equal(job.sandbox, true)
  assert.deepEqual(s.brief, brief)
  assert.ok(!JSON.stringify(env.store.state.events).includes(brief.note))
  assert.ok(!JSON.stringify(env.store.state.tasks).includes(brief.note))
  const reopened = await call('/sessions', { agentId: 'mia', brief }, 201)
  const route = '/sessions/' + reopened.id
  await call(route + '/messages', { text: '查订单 SC20260518' })
  const actual = await call(route + '/candidates', { text: '查订单', brief: { orderId: 'ABC333' } })
  assert.equal(actual.current[0].orderId, 'SC20260518')
  assert.equal(actual.changed, false)
  await env.reopenWorkspace()
  assert.deepEqual(env.store.getSession(id)?.brief, brief)
})

test('候选 · 仅比较计划不派发，按会话限制临时与正式调用，客户和坐席无法注入', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const clientSessionId = randomUUID()
  const spec = {
    agentId: 'mia',
    clientSessionId,
    brief: { orderId: 'AC123', intents: ['order.query'], disablePrefetch: true },
  }
  const { id } = await call('/sessions', spec, 201)
  assert.equal((await call('/sessions', spec, 201)).id, id)
  await call('/sessions', { ...spec, brief: {} }, 409)
  await call('/sessions', { agentId: 'mia', brief: { intents: ['unknown.private'] } }, 400)
  await call('/sessions', { agentId: 'mia', brief: { intents: [] } }, 400)
  await call('/sessions', { agentId: 'mia', brief: { allowWrite: true } }, 400)
  const path = '/sessions/' + id
  const op = await env.account('operator')
  const agent = await env.account('agent')
  const payload = { text: '查订单', brief: { orderId: 'AC123' } }
  const guest = await env.guest.call('/sessions', { brief: spec.brief }, 201)
  assert.equal(env.store.getSession(guest.id)?.brief, undefined)
  await agent.call(path + '/candidates', payload, 403)
  const before = env.store.state.events.length
  const result = await op.call(path + '/candidates', payload)
  assert.equal(result.current[0].prefetch, false)
  assert.equal(result.candidate[0].prefetch, true)
  assert.equal(result.changed, true)
  assert.equal(env.store.state.events.length, before)
  assert.equal(env.store.state.tasks.length, 0)
  assert.equal(env.store.getSession(id)?.messages.length, 0)
  await call(path + '/partial', { text: '查询物流 SC20260519' })
  assert.equal(env.store.getSession(id)?.intents.at(-1)?.preview, undefined)
  await call(path + '/messages', { text: '查询物流 SC20260519' })
  assert.equal(env.store.getSession(id)?.intents.at(-1)?.status, 'blocked')
  assert.equal(env.store.state.tasks.length, 0)
})

test('候选 · 智能体规则不可降级，隐式单号不随意图被映射到变更工具', () => {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '',
    channel: 'chat',
    status: 'active',
    agentId: 'mia',
    messages: [],
    intents: [],
    createdAt: 0,
    updatedAt: 0,
    brief: { orderId: 'AC123' },
  }
  state.policy.minConfidence = 1
  const result = candidates(state, session, { text: '查订单 SC20260519', brief: { minConfidence: 0 } })
  assert.equal(result.candidate[0].action, 'blocked')
  state.policy.minConfidence = 0.1
  const rule = state.rules.find((r) => r.type === 'order.query')!
  rule.capabilityId = 'order.cancel'
  const [plan] = planTurn(state, 'mia', '查订单', session)
  assert.equal(plan.intent.status, 'missing')
  assert.equal(plan.intent.entities.orderId, undefined)
  assert.deepEqual(plan.calls, [])
})
