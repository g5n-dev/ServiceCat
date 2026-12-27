import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { openServiceCat, type ServiceCatHandle } from '../../server/tau2/servicecat.ts'

let serviceCat: ServiceCatHandle | null = null

after(async () => {
  await serviceCat?.close()
  serviceCat = null
})

test('real local ServiceCat loopback: session, write task, approval, receipt, decision read-back', async () => {
  serviceCat = await openServiceCat()
  const agents = serviceCat.agents()
  const agentId = agents.find((a) => a.enabled)?.id ?? agents[0].id
  assert.ok(agentId, 'expected an enabled agent')

  const session = await serviceCat.createSession(agentId, 'chat')
  const sent = await serviceCat.sendMessage(session.id, '取消订单 SC20260518')
  await serviceCat.refresh()

  const live = serviceCat.session(session.id)
  assert.ok(live, 'live session must be persisted')
  assert.equal(live.id, session.id)
  assert.ok(live.messages.some((m) => m.role === 'user' && m.id === sent.id), 'sent user message must be persisted')

  const intents = serviceCat.intentsFor(session.id)
  assert.ok(intents.length > 0, 'expected at least one real intent')
  const cancelIntent = intents.find((i) => i.type === 'order.cancel')
  assert.ok(cancelIntent, 'expected order.cancel intent from the live matcher')

  const jobs = serviceCat.tasksFor(session.id)
  assert.ok(jobs.length > 0, 'expected a real write task')
  const job = jobs[0]
  assert.equal(job.approval, true)
  assert.equal(job.status, 'waiting_approval')

  await serviceCat.approve(job.id)
  const afterApprove = serviceCat.tasksFor(session.id).find((x) => x.id === job.id)
  assert.ok(afterApprove, 'approved task must remain in the live journal')
  assert.notEqual(afterApprove.status, 'waiting_approval')

  const decisions = await serviceCat.decisions(job.id)
  const approve = decisions.find((d) => d.action === 'approve')
  const complete = decisions.find((d) => d.action === 'complete')
  assert.ok(approve, 'approve decision must be recorded on the real journal')
  assert.equal(approve.actorName, 'admin')
  assert.equal(approve.outcome, 'approved')
  assert.ok(complete, 'complete/receipt decision must be recorded')
  assert.equal(complete.actorName, 'system')
  assert.ok(complete.outcome === 'completed' || complete.outcome === 'failed')
})

test('real regression pipeline: collect a turn evaluation and replay through compare with source link', async () => {
  if (!serviceCat) serviceCat = await openServiceCat()
  const agentId = serviceCat.agents().find((a) => a.enabled)?.id!
  const session = await serviceCat.createSession(agentId, 'chat')
  const sent = await serviceCat.sendMessage(session.id, '转人工客服')
  await serviceCat.refresh()

  const collect = await serviceCat.collectEvaluation({
    agentId,
    source: { kind: 'turn', sessionId: session.id },
    rows: [{ id: sent.id, text: '转人工客服', expected: 'human.transfer' }],
  })
  assert.ok(collect.ids.length >= 1, 'collect must persist at least one evaluation')

  const persisted = serviceCat
    .evaluations()
    .find((e) => e.origin?.kind === 'turn' && e.origin.messageId === sent.id)
  assert.ok(persisted, 'evaluation must be persisted with the real turn origin')
  assert.equal(persisted.origin?.kind, 'turn')
  if (persisted.origin?.kind === 'turn') assert.equal(persisted.origin.sessionId, session.id)

  const rows = await serviceCat.compare()
  const replay = rows.find((r) => r.messageId === sent.id && r.sessionId === session.id)
  assert.ok(replay, 'replayed row must exist for the real turn')
  assert.equal(replay.source, 'evaluation')
  assert.equal(replay.expected, 'human.transfer')
  assert.equal(replay.live.actual, 'human.transfer')
  assert.equal(replay.live.passed, true)
})
