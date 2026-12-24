import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import { planTurn } from '../server/intent.ts'
import { candidates } from '../server/candidates.ts'
import { seed } from '../server/seed.ts'
import { defaultTopic } from '../topic.ts'
import { digest, inspectPlan } from '../server/taskPlan.ts'
import type { Task } from '../shared.ts'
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

test('主题过滤的合成关键词不能把开场号升级成客户明确提供的单号', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const { state } = env.store
  state.agents[0].topic = { ...defaultTopic, enabled: true, roots: ['order.query'] }
  state.rules.find((r) => r.type === 'order.cancel')!.parentId = 'order.query'
  const brief = { orderId: 'SC20260519' }
  const { id } = await call('/sessions', { agentId: 'mia', brief }, 201)
  const s = env.store.getSession(id)!
  const path = '/sessions/' + id
  await call(path + '/messages', { text: '查询订单和营业时间' })
  const lookup = s.intents.at(-1)!
  assert.equal(lookup.topic?.action, 'filter')
  assert.equal(lookup.entities.orderId, 'SC20260519')
  assert.equal(lookup.briefOrder, true)
  assert.equal(env.store.state.tasks.length, 1)
  const preview = await call(path + '/candidates', { text: '取消订单', brief })
  assert.equal(preview.current[0].action, 'ask')
  await call(path + '/messages', { text: '取消订单' })
  assert.equal(s.intents.at(-1)?.status, 'missing')
  assert.equal(env.store.state.tasks.length, 1)
  const fresh = await call('/sessions', { agentId: 'mia', brief }, 201)
  const changed = await call('/sessions/' + fresh.id + '/candidates', { text: '换个话题，查订单', brief })
  assert.equal(changed.current[0].action, 'ask')
  await call('/sessions/' + fresh.id + '/messages', { text: '换个话题，查订单' })
  assert.equal(env.store.getSession(fresh.id)?.intents.at(-1)?.status, 'missing')
})

test('限定意图的人工通道只放行转人工，不能借规则别名或通配流程调用其他能力', async (t) => {
  const env = await environment(t)
  const { state } = env.store
  const { call } = env.admin
  const brief = { intents: ['logistics.query'] }
  const { id } = await call('/sessions', { agentId: 'mia', brief }, 201)
  const s = env.store.getSession(id)!
  const text = '转人工 AC000'
  const rule = state.rules.find((r) => r.type === 'human.transfer')!
  rule.capabilityId = 'order.query'
  const unrestricted = planTurn(state, 'mia', text, { ...s, brief: undefined })[0]
  const [blocked] = planTurn(state, 'mia', text, s)
  assert.equal(blocked.intent.status, 'blocked')
  assert.deepEqual(blocked.calls, [])
  const cap = state.capabilities.find((c) => c.id === 'order.query')!
  const job: Task = {
    id: 'example',
    sessionId: s.id,
    intentId: unrestricted.intent.id,
    createdAt: 0,
    updatedAt: 0,
    status: 'queued',
    attempts: 0,
    agentId: 'mia',
    capabilityId: cap.id,
    fingerprint: digest(state, s, unrestricted.intent, cap),
    input: { orderId: 'AC000' },
  }
  assert.equal(typeof inspectPlan(state, s, unrestricted.intent, job), 'string')
  rule.capabilityId = 'human.transfer'
  state.agents[0].flowId = state.flows[0].id
  const node = state.flows[0].nodes.find((n) => n.type === 'capability')!
  node.value = 'order.query'
  await call('/sessions/' + id + '/messages', { text })
  assert.equal(s.intents.at(-1)?.status, 'blocked')
  assert.equal(state.tasks.length, 0)
  node.value = ''
  await call('/sessions/' + id + '/messages', { text: '找人工客服' })
  assert.equal(s.status, 'human')
  assert.equal(state.tasks[0].capabilityId, 'human.transfer')
})

test('候选和正式输入共用撤回判定，撤回临时稿不污染开场单号', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const brief = { orderId: 'SC20260519', intents: ['order.query'] }
  const { id } = await call('/sessions', { agentId: 'mia', brief }, 201)
  const s = env.store.getSession(id)!
  const path = '/sessions/' + id
  await call(path + '/partial', { text: '查订单 AB000' })
  await call(path + '/partial', { text: '' })
  const lookup = await call(path + '/candidates', { text: '查订单', brief })
  assert.equal(lookup.current[0].orderId, brief.orderId)
  const retract = await call(path + '/candidates', { text: '不要取消订单', brief: {} })
  assert.equal(retract.current[0].action, 'reply')
  assert.equal(retract.changed, false)
  const replace = await call(path + '/candidates', { text: '不要取消订单，改查订单 SC20260518', brief })
  assert.equal(replace.current[0].action, 'tool')
  assert.equal(replace.current[0].orderId, 'SC20260518')
  assert.equal(s.messages.length, 0)
  await call(path + '/messages', { text: '不要取消订单' })
  assert.equal(s.messages.at(-1)?.role, 'assistant')
  assert.equal(env.store.state.tasks.length, 0)
})

test('明确选择一项变更后分支不应恢复本轮被撤回的竞争变更', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const { id } = await call('/sessions', { agentId: 'mia' }, 201)
  const s = env.store.getSession(id)!
  const path = '/sessions/' + id
  await call(path + '/messages', { text: '取消订单和退款' })
  await call(path + '/messages', { text: '取消订单 SC20260518' })
  const { id: early } = await call(path + '/fork', { messageId: s.messages[0].id }, 201)
  assert.equal(env.store.getSession(early)!.intents.filter((i) => i.status === 'missing').length, 2)
  const { id: branch } = await call(path + '/fork', { messageId: s.messages[2].id }, 201)
  assert.equal(env.store.getSession(branch)!.intents.filter((i) => i.status === 'missing').length, 0)
  const request = { text: 'SC20260519', brief: {} }
  const source = await call(path + '/candidates', request)
  const fork = await call('/sessions/' + branch + '/candidates', request)
  assert.equal(source.current[0].type, 'order.query')
  assert.deepEqual(fork.current, source.current)
})

test('分支重建保留英文拒绝，补单号不会恢复已经撤回的变更', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const { id } = await call('/sessions', { agentId: 'mia' }, 201)
  const path = '/sessions/' + id
  await call(path + '/messages', { text: '取消订单' })
  const retract = await call(path + '/candidates', { text: 'no', brief: {} })
  assert.equal(retract.current[0].action, 'reply')
  await call(path + '/messages', { text: 'no' })
  const s = env.store.getSession(id)!
  const branch = await call(path + '/fork', { messageId: s.messages[2].id }, 201)
  assert.equal(branch.intents[0].status, 'cancelled')
  await call('/sessions/' + branch.id + '/messages', { text: 'SC20260518' })
  assert.deepEqual(
    env.store.state.tasks.map((j) => j.capabilityId),
    ['order.query'],
  )
  assert.equal(env.store.state.tasks[0].sandbox, true)
})
