import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Intent, Session } from '../shared.ts'
import {
  hasActiveBatchWrite,
  parseBatchReference,
  recentOrderIds,
  resolveBatchOrders,
} from '../server/batchReference.ts'
import { environment } from './httpFixture.ts'
import { setTimeout as delay } from 'node:timers/promises'

const a = 'SC20260518'
const b = 'SC20260519'
let sequence = 0
function intent(input: Partial<Intent> & { entities: Record<string, string> }): Intent {
  return {
    id: 'intent-' + ++sequence,
    type: 'order.query',
    confidence: 1,
    risk: 'low',
    revision: 1,
    status: 'completed',
    createdAt: sequence,
    ...input,
  }
}
function session(intents: Intent[]): Session {
  return {
    id: 'batch-session',
    name: '批量指代',
    channel: 'chat',
    agentId: 'mia',
    status: 'active',
    messages: [],
    intents,
    createdAt: 1,
    updatedAt: sequence,
  }
}

test('共享批量指代不能把退款和取消静默归为同一种写操作', () => {
  for (const text of ['那两笔退款和取消订单都办了', '剩下的退款和取消都处理'])
    assert.equal(parseBatchReference(text), 'ambiguous-operation', text)
  assert.deepEqual(parseBatchReference('那两笔都退款'), {
    scope: 'counted',
    count: 2,
    operation: 'order.refund',
  })
  assert.deepEqual(parseBatchReference('剩下的都取消'), {
    scope: 'remaining',
    operation: 'order.cancel',
  })
})

test('批量目标排除状态追问和失效假设，保留已完成查询作为明确指代来源', () => {
  const s = session([
    intent({ entities: { orderId: a } }),
    intent({ entities: { orderId: b }, inquiryFor: 'order.refund', type: 'order.refund' }),
    intent({ entities: { orderId: 'SC20260520' }, status: 'provisional' }),
  ])
  assert.deepEqual(recentOrderIds(s), [a])
  assert.deepEqual(resolveBatchOrders(s, { scope: 'remaining', operation: 'order.cancel' }), [a])
})

test('已有在途申请时批量重提必须澄清，不能生成同单或跨业务竞争写', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '退款 ' + a })
  await guest.call('/sessions/' + id + '/messages', { text: '取消订单 ' + b })
  const before = structuredClone(store.state.tasks)
  assert.equal(before.length, 2)
  assert.equal(hasActiveBatchWrite(store.getSession(id)!, a), true)
  assert.equal(hasActiveBatchWrite(store.getSession(id)!, b), true)
  await guest.call('/sessions/' + id + '/messages', { text: '那两笔都退款' })
  const latest = store.getSession(id)!.intents.at(-1)!
  assert.equal(latest.status, 'missing')
  assert.match(latest.reason ?? '', /已有尚未结束的申请|逐笔/)
  assert.equal(store.state.tasks.length, before.length)
  assert.deepEqual(
    store.state.tasks.map((job) => [job.id, job.status, job.input.orderId]),
    before.map((job) => [job.id, job.status, job.input.orderId]),
  )
  const orders = (await admin.call('/state')).orders
  assert.equal(orders.find((order: { id: string }) => order.id === a).status, '未发货')
  assert.equal(orders.find((order: { id: string }) => order.id === b).status, '已发货')
})

test('两次明确查询可形成批量展开，原话与规划子句分离且审批后真实写回', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a + '，查订单 ' + b })
  const source = '那两笔都取消'
  await guest.call('/sessions/' + id + '/messages', { text: source })
  const jobs = store.state.tasks.filter((job) => job.capabilityId === 'order.cancel')
  assert.deepEqual(jobs.map((job) => [job.input.orderId, job.status, job.approval]).sort(), [
    [a, 'waiting_approval', true],
    [b, 'waiting_approval', true],
  ])
  assert.ok(jobs.every((job) => job.input.text === source))
  assert.ok(jobs.every((job) => job.input.resolvedClause === '取消订单 ' + job.input.orderId))
  const selected = jobs.find((job) => job.input.orderId === a)!
  const owner = store.getSession(id)!.intents.find((item) => item.id === selected.intentId)!
  assert.equal(owner.batchExpansion?.sourceText, source)
  assert.equal(owner.batchExpansion?.resolvedClause, '取消订单 ' + a)
  assert.equal(owner.batchExpansion?.sourceMessageId, owner.messageId)
  await admin.call('/tasks/' + selected.id + '/approve', {})
  for (let n = 0; n < 100 && !['completed', 'failed'].includes(selected.status); n++) await delay(10)
  assert.equal(selected.status, 'completed', selected.error)
  const state = await admin.call('/state')
  assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '已取消')
  const audit = await admin.call('/tasks/' + selected.id + '/decisions')
  const approval = audit.decisions.find((row: { action: string }) => row.action === 'approve')
  const completion = audit.decisions.find((row: { action: string }) => row.action === 'complete')
  assert.equal(JSON.parse(approval.beforeSnapshot).status, '未发货')
  assert.equal(JSON.parse(completion.afterSnapshot).status, '已取消')
  assert.equal(completion.priorDecisionId, approval.id)
  assert.match(completion.resultHash, /^[a-f0-9]{64}$/)
})

test('批量展开证据被篡改时，审批后的运行时复核拒绝写回', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a })
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + b })
  await guest.call('/sessions/' + id + '/messages', { text: '那两笔都取消' })
  const selected = store.state.tasks.find(
    (job) => job.capabilityId === 'order.cancel' && job.input.orderId === a,
  )!
  selected.input.resolvedClause = '取消订单 ' + b
  await admin.call('/tasks/' + selected.id + '/approve', {})
  for (let n = 0; n < 100 && !['completed', 'failed'].includes(selected.status); n++) await delay(10)
  assert.equal(selected.status, 'failed')
  assert.match(selected.error ?? '', /批量展开与原话血缘不一致/)
  const state = await admin.call('/state')
  assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '未发货')
  const audit = await admin.call('/tasks/' + selected.id + '/decisions')
  const failure = audit.decisions.find((row: { action: string }) => row.action === 'fail')
  assert.ok(failure, JSON.stringify(audit.decisions.map((row: { action: string }) => row.action)))
  assert.equal(failure.outcome, 'plan_rejected')
  assert.equal(JSON.parse(failure.afterSnapshot).status, '未发货')
})

test('展开记录的操作必须与实际能力一致：内部自洽地串改 operation 仍被复核拒绝', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a })
  await guest.call('/sessions/' + id + '/messages', { text: '剩下的都取消' })
  const job = store.state.tasks.find(
    (j) => j.sessionId === id && j.capabilityId === 'order.cancel' && j.input.orderId === a,
  )!
  const intent = store.getSession(id)!.intents.find((i) => i.id === job.intentId)!
  // Rewrite the expansion as a refund consistently, leaving the capability
  // and task intent untouched. The recorded operation must still match the
  // bound capability, otherwise the audit clause and executed mutation diverge.
  intent.batchExpansion!.operation = 'order.refund'
  intent.batchExpansion!.resolvedClause = '申请退款 ' + a
  job.input.resolvedClause = '申请退款 ' + a
  await admin.call('/tasks/' + job.id + '/approve', {})
  for (let n = 0; n < 100 && !['completed', 'failed'].includes(job.status); n++) await delay(10)
  assert.equal(job.status, 'failed')
  assert.match(job.error ?? '', /批量展开与原话血缘不一致/)
  const state = await admin.call('/state')
  assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '未发货')
})

test('展开组号与任务记录不一致（intent 侧或任务侧被篡改）均拒绝写回', async (t) => {
  const cases: Array<{ name: string; mutate: (job: any, intent: any) => void }> = [
    { name: 'intent 侧组号', mutate: (_job, intent) => (intent.batchExpansion!.groupId = 'tampered') },
    { name: '任务侧组号', mutate: (job) => (job.input.batchGroupId = 'tampered') },
  ]
  for (const { name, mutate } of cases) {
    const env = await environment(t)
    const { admin, guest, store } = env
    const { id } = await guest.call('/sessions', {}, 201)
    await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a + '，查订单 ' + b })
    await guest.call('/sessions/' + id + '/messages', { text: '那两笔都取消' })
    const job = store.state.tasks.find(
      (j) => j.sessionId === id && j.capabilityId === 'order.cancel' && j.input.orderId === a,
    )!
    const intent = store.getSession(id)!.intents.find((i) => i.id === job.intentId)!
    mutate(job, intent)
    await admin.call('/tasks/' + job.id + '/approve', {})
    for (let n = 0; n < 100 && !['completed', 'failed'].includes(job.status); n++) await delay(10)
    assert.equal(job.status, 'failed', name)
    assert.match(job.error ?? '', /批量展开与原话血缘不一致/, name)
    const state = await admin.call('/state')
    assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '未发货')
    await env.reopenWorkspace()
  }
})

test('重启后批量展开血缘保留：同胞任务共享组号、字段可回溯，审批后正常写回', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a + '，查订单 ' + b })
  await guest.call('/sessions/' + id + '/messages', { text: '那两笔都取消' })
  const before = env.store.state.tasks
    .filter((j) => j.sessionId === id && j.capabilityId === 'order.cancel')
    .map((j) => ({ order: j.input.orderId, clause: j.input.resolvedClause, group: j.input.batchGroupId }))
  await env.reopenWorkspace()
  const after = env.store.state.tasks.filter((j) => j.sessionId === id && j.capabilityId === 'order.cancel')
  assert.equal(after.length, 2)
  const session = env.store.getSession(id)!
  const restored = after.map((j) => ({
    order: j.input.orderId,
    clause: j.input.resolvedClause,
    group: j.input.batchGroupId,
  }))
  assert.deepEqual(restored, before)
  const groups = new Set(after.map((j) => j.input.batchGroupId))
  assert.equal(groups.size, 1)
  for (const j of after) {
    const intent = session.intents.find((i) => i.id === j.intentId)!
    assert.equal(intent.batchExpansion?.sourceText, '那两笔都取消')
    assert.equal(intent.batchExpansion?.resolvedClause, j.input.resolvedClause)
    assert.equal(intent.batchExpansion?.groupId, j.input.batchGroupId)
    assert.equal(intent.batchExpansion?.orderId, j.input.orderId)
    assert.equal(intent.batchExpansion?.operation, 'order.cancel')
  }
  const target = after.find((j) => j.input.orderId === a)!
  await admin.call('/tasks/' + target.id + '/approve', {})
  for (let n = 0; n < 100 && !['completed', 'failed'].includes(target.status); n++) await delay(10)
  assert.equal(target.status, 'completed', target.error)
  const state = await admin.call('/state')
  assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '已取消')
})

test('重启后篡改批量展开血缘，运行时复核仍拒绝写回', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 ' + a })
  await guest.call('/sessions/' + id + '/messages', { text: '剩下的都取消' })
  await env.reopenWorkspace()
  const job = env.store.state.tasks.find(
    (j) => j.sessionId === id && j.capabilityId === 'order.cancel' && j.input.orderId === a,
  )!
  const intent = env.store.getSession(id)!.intents.find((i) => i.id === job.intentId)!
  intent.batchExpansion!.operation = 'order.refund'
  intent.batchExpansion!.resolvedClause = '申请退款 ' + a
  job.input.resolvedClause = '申请退款 ' + a
  await admin.call('/tasks/' + job.id + '/approve', {})
  for (let n = 0; n < 100 && !['completed', 'failed'].includes(job.status); n++) await delay(10)
  assert.equal(job.status, 'failed')
  assert.match(job.error ?? '', /批量展开与原话血缘不一致/)
  const state = await admin.call('/state')
  assert.equal(state.orders.find((order: { id: string }) => order.id === a).status, '未发货')
})
