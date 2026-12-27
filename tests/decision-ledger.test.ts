import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import { fixture, note } from './connectorFixture.ts'
import { taskDecision } from '../server/decisionLog.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

test('审批决策不可变落账，保留对象/策略/原话血缘并在重启和事件裁剪后存活', async (t) => {
  const env = await environment(t)
  const { id } = await env.guest.call('/sessions', {}, 201)
  await env.guest.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
  const job = env.store.state.tasks.find((task) => task.capabilityId === 'order.cancel')!
  await env.guest.call('/tasks/' + job.id + '/decisions', {}, 403)
  const agent = await env.account('agent')
  await agent.call('/tasks/' + job.id + '/decisions', {}, 403)
  const me = await env.admin.call('/auth/me')
  await env.admin.call('/tasks/' + job.id + '/approve', {})
  const { decisions } = await env.admin.call('/tasks/' + job.id + '/decisions')
  assert.deepEqual(
    decisions.map((item: { action: string }) => item.action),
    ['approve', 'complete'],
  )
  const row = decisions[0]
  assert.equal(row.action, 'approve')
  assert.equal(row.actorName, 'admin')
  assert.equal(row.actorId, me.user.id)
  assert.equal(row.sandbox, false)
  assert.equal(row.outcome, 'approved')
  assert.equal(row.taskId, job.id)
  assert.equal(row.intentId, job.intentId)
  assert.equal(row.sessionId, id)
  assert.ok(row.traceId)
  assert.equal(row.fingerprint, job.fingerprint)
  assert.equal(row.policyRevision, env.store.state.policyRevision)
  assert.match(row.policyVersion ?? '', /^[a-f0-9]{12}$/)
  assert.match(row.promptVersion ?? '', /^[a-f0-9]{12}$/)
  assert.equal(row.inputHash.length, 64)
  assert.equal(JSON.parse(row.inputSnapshot).orderId, 'SC20260518')
  assert.equal(JSON.parse(row.beforeSnapshot).status, '未发货')
  assert.equal(row.priorDecisionId, undefined)
  await env.reopenWorkspace()
  assert.equal(env.store.listDecisions(job.id)[0].id, row.id)
  env.store.state.settings.retentionDays = 0
  env.store.trim()
  assert.equal(env.store.listDecisions(job.id)[0].traceId, row.traceId)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  assert.throws(
    () => db.prepare('UPDATE task_decisions SET body=? WHERE id=?').run('{}', row.id),
    /immutable/,
  )
  assert.throws(() => db.prepare('DELETE FROM task_decisions WHERE id=?').run(row.id), /immutable/)
  db.close()
})

test('回执登记与人工接受形成有序决策链，角色权限和审计快照一致', async (t) => {
  const f = await fixture(t)
  f.response.body = { orderId: 'SC20260518', operation: 'order.refund', status: 'refunded', success: true }
  const v = await f.open()
  await v.send()
  await f.admin.call(v.path() + '/receipt', { receiptId: 'R-LEDGER', executedAt: Date.now() })
  await f.admin.call(v.path() + '/accept', { receiptId: 'R-LEDGER', note })
  const { decisions } = await f.admin.call(v.path() + '/decisions')
  assert.deepEqual(
    decisions.map((row: { action: string }) => row.action),
    ['receipt', 'accept'],
  )
  assert.equal(decisions[0].actorName, 'admin')
  assert.equal(decisions[0].outcome, 'reported')
  assert.equal(decisions[1].outcome, 'accepted')
  assert.equal(decisions[1].priorDecisionId, decisions[0].id)
  assert.equal(decisions[1].note, note)
  assert.notEqual(decisions[0].id, decisions[1].id)
})

test('知识引用保留字符串修订号且只关联同轮，沙箱裁决显式标记', async (t) => {
  const env = await environment(t)
  const { id } = await env.guest.call('/sessions', {}, 201)
  await env.guest.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
  const job = env.store.state.tasks.find((task) => task.capabilityId === 'order.cancel')!
  const session = env.store.getSession(id)!
  const owner = session.intents.find((intent) => intent.id === job.intentId)!
  const knowledgeIntent = {
    ...owner,
    id: 'knowledge-same-turn',
    type: 'knowledge.query',
    capabilityId: 'knowledge.query',
  }
  const otherIntent = {
    ...knowledgeIntent,
    id: 'knowledge-other-turn',
    messageId: 'another-message',
  }
  session.intents.push(knowledgeIntent, otherIntent)
  for (const [intentId, documentEntityId] of [
    [knowledgeIntent.id, 'doc-current'],
    [otherIntent.id, 'doc-unrelated'],
  ] as const) {
    env.store.state.tasks.push({
      ...structuredClone(job),
      id: 'task-' + intentId,
      intentId,
      capabilityId: 'knowledge.query',
      status: 'completed',
      result: { documentEntityId, documentRevision: 'rev-2026-12-27' },
    })
  }
  const row = taskDecision(
    env.store.state,
    session,
    { ...job, sandbox: true },
    {
      action: 'approve',
      actor: { id: 'account-stable-id', name: 'admin' },
      outcome: 'approved',
      traceId: job.traceId as string,
      tenantId: 'tenant-test',
    },
  )
  assert.deepEqual(row.knowledgeRefs, [
    { documentEntityId: 'doc-current', documentRevision: 'rev-2026-12-27' },
  ])
  assert.equal(row.sandbox, true)
  assert.equal(row.actorId, 'account-stable-id')
})
