import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { inquiryTaskFor, orderAttempts } from '../receiptHistory.ts'
import type { Session, Task } from '../shared.ts'
import { unavailableInquiry } from '../server/receiptInquiry.ts'
import { fixture, orderId, other, capabilityId } from './connectorFixture.ts'

const alias = '办理返款 ' + orderId
const alt = '售后退费 ' + orderId
const x = '退款 ' + orderId
const first = '第一笔' + x + ' 处理了吗？'
const second = '第二笔' + x + ' 处理了吗？'
const stop = '撤回第一笔' + x
const stopLater = '撤回第二笔' + x

async function setup(t: TestContext) {
  const ctx = await fixture(t)
  const { env, admin } = ctx
  const original = structuredClone(env.store.state.rules.find((r) => r.id === 'alias-credit')!)
  const next = { ...original, id: 'custom-return', type: 'service.return', keywords: ['售后退费'] }
  await admin.call('/rules', next)
  async function start(later = x) {
    const v = await ctx.open()
    await v.send(alias)
    const old = v.current()
    await v.send('撤回' + alias)
    assert.equal(old.status, 'cancelled')
    await v.send(later)
    const recent = v.current()
    assert.equal(recent.status, 'waiting_approval')
    const last = () => v.session().intents.at(-1)!
    const reply = () => v.session().messages.at(-1)!.text
    const owner = () => inquiryTaskFor(v.session(), last(), v.jobs())
    return { ...v, old, recent, last, reply, owner }
  }
  return { ...ctx, original, next, start }
}

test('删除、改类型、换能力或停用旧别名，不重排申请。第二笔仍能按实际顺序读和撤回', async (t) => {
  const { admin, env, original, start, traffic } = await setup(t)
  for (const change of ['remove', 'type', 'capability', 'off', 'name']) {
    const { send, current, old, recent, last, owner, reply } = await start()
    if (change === 'remove') await admin.call('/rules/' + original.id, undefined, 200, 'DELETE')
    else
      await admin.call('/rules', {
        ...original,
        ...(change === 'type'
          ? { type: 'other.service' }
          : change === 'capability'
            ? { capabilityId: 'order.cancel' }
            : change === 'name'
              ? { name: '仓库原路返款' }
              : { enabled: false }),
      })
    await env.reopenWorkspace()
    await send(first)
    if (change === 'name') assert.equal(owner()?.id, old.id)
    else {
      assert.equal(reply(), unavailableInquiry, change)
      assert.equal(last().inquiryTaskId, undefined)
    }
    await send(stop)
    assert.equal(current().status, 'waiting_approval', change)
    await send(second)
    assert.equal(owner()?.id, recent.id)
    assert.equal(last().inquiryOrdinal, 2)
    await send(stopLater)
    assert.equal(current().status, 'cancelled')
    for (const job of [old, recent]) await admin.call('/tasks/' + job.id + '/approve', {}, 400)
    await admin.call('/rules', original)
  }
  assert.equal(traffic.length, 0)
})

test('同能力不同别名按自己的历史定位，旧关键词改归或失效后不能指向另一笔', async (t) => {
  const { admin, env, original, next, start, traffic } = await setup(t)
  const { send, current, old, recent, last, owner, reply } = await start(alt)
  for (const [label, record] of [
    [alias, old],
    [alt, recent],
  ] as const) {
    await send('第一笔' + label + ' 处理了吗？')
    assert.equal(owner()?.id, record.id)
    assert.equal(last().inquiryOrdinal, 1)
    assert.equal(last().inquiryRuleId, label === alias ? original.id : next.id)
    await env.reopenWorkspace()
    await send('再说一遍')
    assert.equal(owner()?.id, record.id)
  }
  await admin.call('/rules', { ...original, keywords: ['返还金额'] })
  await send(alias + ' 有结果了吗？')
  assert.equal(reply(), unavailableInquiry)
  await admin.call('/rules', { ...next, keywords: original.keywords })
  await env.reopenWorkspace()
  for (const query of ['第一笔' + alias + ' 处理了吗？', alias + ' 有结果了吗？']) {
    await send(query)
    assert.equal(reply(), unavailableInquiry)
    assert.equal(owner(), undefined)
  }
  await send('撤回第一笔' + alias)
  assert.equal(current().status, 'waiting_approval')
  await send(stopLater)
  assert.equal(current().status, 'cancelled')
  assert.equal(traffic.length, 0)
})

test('重启后原始任务、意图、轮次任一缺失或错绑，不得把第二笔当成第一笔', async (t) => {
  const { start, env, traffic } = await setup(t)
  const samples = []
  for (const kind of [
    'task',
    'owner',
    'both',
    'message',
    'moved',
    'text',
    'id',
    'operation',
    'session',
    'agent',
    'order',
    'capability',
  ])
    samples.push({ kind, ...(await start()) })
  env.store.close()
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    for (const { kind, old, id, session } of samples) {
      const s = structuredClone(session()),
        j = structuredClone(old),
        owner = s.intents[0]
      if (kind === 'task' || kind === 'both') db.prepare('DELETE FROM jobs WHERE id=?').run(old.id)
      if (kind === 'owner' || kind === 'both') s.intents.shift()
      if (kind === 'message') delete owner.messageId
      if (kind === 'moved') owner.messageId = s.intents[1].messageId
      if (kind === 'text') s.messages[0].text = '查物流 ' + other
      if (kind === 'id') j.intentId = 'unknown'
      if (kind === 'order') owner.entities.orderId = other
      if (kind === 'operation') j.orderOperation = 'order.cancel'
      if (kind === 'agent') j.agentId = 'another-agent'
      if (kind === 'session') j.sessionId = 'another-session'
      if (kind === 'capability') j.capabilityId = 'order.refund'
      db.prepare('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify(s), id)
      db.prepare('UPDATE jobs SET body=? WHERE id=?').run(JSON.stringify(j), old.id)
    }
  } finally {
    db.close()
  }
  await env.reopenWorkspace()
  for (const { kind, send, last, current, reply } of samples) {
    await send(first)
    assert.equal(reply(), unavailableInquiry, kind)
    assert.equal(last().inquiryIntentId, undefined)
    await send(stop)
    assert.equal(current().status, 'waiting_approval', kind)
  }
  assert.equal(traffic.length, 0)
})

test('已提交的查询只在完整归属下放行，重启时任务 ID 改变不能联查、批准写入或发送到模拟仓库', async (t) => {
  const { admin, env, start, traffic } = await setup(t)
  const { id, send, session, jobs, recent, reply } = await start()
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  await send(second)
  const read = jobs()[0]
  assert.equal(read.capabilityId, 'order.query')
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  const replacement = { ...recent, id: recent.id + '-replaced' }
  try {
    db.prepare('UPDATE jobs SET id=?,body=? WHERE id=?').run(
      replacement.id,
      JSON.stringify(replacement),
      recent.id,
    )
  } finally {
    db.close()
  }
  await env.reopenWorkspace()
  assert.equal(session().id, id)
  await admin.call('/tasks/' + read.id + '/approve', {})
  assert.equal(reply(), unavailableInquiry)
  await admin.call('/tasks/' + replacement.id + '/approve', {})
  const job = jobs().find((j) => j.id === replacement.id)!
  assert.deepEqual([job.status, job.attempts], ['failed', 0])
  assert.equal(traffic.length, 0)
})

test('回执跳转验证任务、原申请与序号三者，保留无新字段但来源可唯一验证的旧记录', async (t) => {
  const { start } = await setup(t)
  const { send, session, jobs, recent, old } = await start()
  await send(second)
  function find(edit: (s: Session, j: Task[]) => void) {
    const s = structuredClone(session()),
      j = structuredClone(jobs())
    edit(s, j)
    return inquiryTaskFor(s, s.intents.at(-1)!, j)?.id
  }
  assert.equal(
    find(() => {}),
    recent.id,
  )
  assert.equal(
    find((s) => (s.intents.at(-1)!.inquiryOrdinal = 1)),
    undefined,
  )
  assert.equal(
    find((s) => (s.intents.at(-1)!.inquiryTaskId = old.id)),
    undefined,
  )
  assert.equal(
    find((_, j) => j.push({ ...j[0], sessionId: 'different' })),
    undefined,
  )
  assert.equal(
    find((_, j) => (j[0].id = 'new-id')),
    undefined,
  )
  assert.equal(
    find((s) => {
      for (const i of s.intents) delete i.orderAttempt
      delete s.intents.at(-1)!.inquiryTaskId
    }),
    recent.id,
  )
  const rows = orderAttempts(session(), jobs(), { operation: 'order.refund', orderId })
  assert.deepEqual(
    rows?.map(({ task }) => task.id),
    [old.id, recent.id],
  )
  assert.ok(rows?.every(({ task }) => task.capabilityId === capabilityId))
})

test('旧格式原任务与意图同时丢失时，已有冲突证据阻断同单错位，另单与无事件的完整记录照常读写', async (t) => {
  const { start, env, traffic } = await setup(t)
  const bad = await start(),
    intact = await start()
  await bad.send('退款 ' + other)
  env.store.close()
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    for (const user of [bad, intact]) {
      const doc = structuredClone(user.session())
      for (const intent of doc.intents) delete intent.orderAttempt
      if (user === bad) {
        doc.intents.shift()
        db.prepare('DELETE FROM jobs WHERE id=?').run(user.old.id)
      } else db.prepare("DELETE FROM events WHERE json_extract(body,'$.sessionId')=?").run(user.id)
      db.prepare('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify(doc), user.id)
    }
  } finally {
    db.close()
  }
  await env.reopenWorkspace()
  await bad.send(first)
  assert.equal(bad.reply(), unavailableInquiry)
  await bad.send(stop)
  assert.equal(bad.jobs().find((j) => j.id === bad.recent.id)?.status, 'waiting_approval')
  await bad.send('撤回第一笔退款 ' + other)
  assert.equal(bad.current().status, 'cancelled')
  await intact.send(first)
  assert.equal(intact.owner()?.id, intact.old.id)
  await intact.send(stopLater)
  assert.equal(intact.current().status, 'cancelled')
  assert.equal(traffic.length, 0)
})
