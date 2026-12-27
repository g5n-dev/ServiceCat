import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { canReportOrderReceipt } from '../receiptHistory.ts'
import { unavailableInquiry } from '../server/receiptInquiry.ts'
import { capabilityId, fixture, good, orderId } from './connectorFixture.ts'
import type { Task } from '../shared.ts'

const inquiry = '第一笔退款 ' + orderId + ' 处理了吗？'
const stop = '撤回第一笔退款 ' + orderId
const path = (task: Task) => '/tasks/' + task.id + '/'
const evidence = () => ({ receiptId: randomUUID(), executedAt: Date.now() })
const review = (receiptId: string) => ({ receiptId, note: '已检查原始记录' })

test('旧版同意图存在两份独立变更任务时不能任选其一登记、读取或投递', async (t) => {
  const { env, admin, open, response, traffic } = await fixture(t)
  const { id, session, current, send, jobs } = await open()
  response.body = good
  await send()
  const original = current()
  const copy = { ...original, id: randomUUID() }
  const legacy = structuredClone(session())
  delete legacy.intents[0].orderAttempt
  env.store.close()
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    db.prepare('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify(legacy), id)
    db.prepare('INSERT INTO jobs (id,body) VALUES (?,?)').run(copy.id, JSON.stringify(copy))
  } finally {
    db.close()
  }
  await env.reopenWorkspace()
  await send(inquiry)
  assert.equal(session().messages.at(-1)?.text, unavailableInquiry)
  assert.equal(jobs().length, 2)
  for (const task of jobs()) {
    await admin.call(path(task) + 'receipt', evidence(), 409)
    await admin.call(path(task) + 'approve', {})
    assert.equal(task.status, 'failed')
    assert.equal(task.attempts, 0)
  }
  assert.deepEqual(traffic, [])
})

test('同一别名 DSL 回复分支不进入申请队列，重启后实际写入分支才是第一笔', async (t) => {
  const { env, admin, open, response, traffic } = await fixture(t)
  const flow = structuredClone(env.store.state.flows[0])
  const start = flow.nodes.find((node) => node.type === 'trigger')!
  const first = { ...start, value: 'service.credit' }
  flow.nodes = [
    first,
    { ...start, id: 'other', value: '*' },
    { id: 'normal', type: 'capability', value: '', x: 200, y: 300, label: '原有操作' },
    { id: 'rush', type: 'condition', value: 'text=加急', x: 210, y: 45, label: '加急' },
    { id: 'submit', type: 'capability', value: capabilityId, x: 430, y: 15, label: '仓库' },
    { id: 'help', type: 'reply', value: '请提供完整单号。', x: 440, y: 150, label: '说明' },
  ]
  flow.edges = [
    { id: 'default', source: 'other', target: 'normal' },
    { id: 'condition', source: first.id, target: 'rush' },
    { id: 'submit-now', source: 'rush', target: 'submit', branch: 'yes' },
    { id: 'direct', source: 'rush', target: 'help', branch: 'no' },
  ]
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const { send, session, jobs, current, approve } = await open()
  const text = '办理返款 ' + orderId
  await send(text)
  assert.equal(jobs().length, 0)
  await env.reopenWorkspace()
  assert.equal(session().intents[0].orderAttemptAbsent, true)
  await send('加急' + text)
  assert.equal(current().status, 'waiting_approval')
  await send(inquiry)
  assert.equal(session().intents.at(-1)?.inquiryTaskId, current().id)
  response.body = good
  assert.equal((await approve()).status, 'completed')
  assert.equal(traffic.length, 1)
})

test('客户接入端不能以执行回执冒充内部审批读取，查单与写入仍按各自权限处理', async (t) => {
  const { env, admin, traffic } = await fixture(t)
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  const { baseUrl, key } = await admin.call('/entry-settings', { action: 'rotate', agentId: 'mia' })
  const post = async (url: string, body: object, expected = 200) => {
    const response = await fetch(baseUrl + url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, expected)
    return response.json()
  }
  const { sessionId } = await post('/messages', { text: '退款 ' + orderId })
  await post('/messages', { text: inquiry, sessionId })
  const endpoint = '/sessions/' + sessionId + '/actions'
  const session = () => env.store.getSession(sessionId)!
  const status = session().intents.at(-1)!
  const report = { turnId: status.messageId, capabilityId: 'order.query', ...evidence() }
  await post(endpoint, report, 409)
  await env.reopenWorkspace()
  await post(endpoint, report, 409)
  const [read, write] = env.store.state.tasks
  assert.equal(read.receipt, undefined)
  await admin.call(path(read) + 'approve', {})
  assert.equal(session().intents.at(-1)?.inquiryTaskId, write.id)
  assert.equal(write.status, 'waiting_approval')
  await post(endpoint, { turnId: session().intents[0].messageId, capabilityId, ...evidence() })
  assert.equal(write.receipt?.source, 'entry')
  assert.deepEqual(traffic, [])
})

test('同单开票属于独立高风险业务，等待、撤回和已执行均不占用退款序号或阻断投递', async (t) => {
  const { env, admin, open, traffic, cap, response } = await fixture(t)
  const invoice = {
    ...cap,
    id: 'warehouse.invoice',
    name: '开票',
    url: cap.url.replace('/refund', '/invoice'),
  }
  await admin.call('/capabilities', invoice)
  const agent = env.store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, invoice.id] })
  const alias = env.store.state.rules.find((r) => r.id === 'alias-credit')!
  await admin.call('/rules', {
    ...alias,
    id: 'invoice',
    type: 'service.invoice',
    name: '开票',
    keywords: ['办理发票'],
    capabilityId: invoice.id,
  })
  response.body = good
  for (const flow of ['pending', 'cancel', 'approve']) {
    const { send, jobs, current, session, approve } = await open()
    await send('办理发票 ' + orderId)
    assert.equal(jobs()[0].capabilityId, invoice.id)
    if (flow !== 'pending') await admin.call(path(jobs()[0]) + flow, {})
    await send()
    const id = current().id
    await env.reopenWorkspace()
    await send(inquiry)
    assert.equal(session().intents.at(-1)?.inquiryTaskId, id)
    assert.equal(session().intents.at(-1)?.inquiryOrdinal, 1)
    if (flow === 'pending') {
      await send(stop)
      assert.equal(current().status, 'cancelled')
      assert.equal(jobs()[1].status, 'waiting_approval')
    } else assert.equal((await approve()).status, 'completed')
  }
  assert.equal(traffic.filter((row) => row.body.intent === 'order.refund').length, 2)
})

test('关键词从退款改派到撤单后不把同单新业务当作旧申请，明确的新名称仍可查询和撤回', async (t) => {
  const { env, admin, open, traffic } = await fixture(t)
  const original = structuredClone(env.store.state.rules.find((r) => r.id === 'alias-credit')!)
  const next = {
    ...original,
    id: 'archive',
    type: 'service.close',
    name: '归档',
    keywords: ['办理归档'],
    capabilityId: 'order.cancel',
  }
  await admin.call('/rules', next)
  const old = '办理返款 ' + orderId
  const fresh = '办理归档 ' + orderId
  const { send, session, jobs, current } = await open()
  await send(old)
  await send('不要' + old)
  assert.equal(current().status, 'cancelled')
  await send(fresh)
  const recent = jobs()[0].id
  await admin.call('/rules', { ...original, keywords: ['原路返款'] })
  await admin.call('/rules', { ...next, keywords: [...original.keywords, ...next.keywords] })
  await env.reopenWorkspace()
  for (const text of ['第一笔' + old + ' 处理了吗？', old + ' 有结果了吗？']) {
    await send(text)
    assert.equal(session().messages.at(-1)?.text, unavailableInquiry)
    assert.equal(session().intents.at(-1)?.inquiryTaskId, undefined)
  }
  for (const text of ['撤回第一笔' + old, '不要' + old]) {
    await send(text)
    assert.equal(jobs()[0].status, 'waiting_approval', text)
  }
  await send('第一笔' + fresh + ' 处理了吗？')
  assert.equal(session().intents.at(-1)?.inquiryTaskId, recent)
  await send('撤回第一笔' + fresh)
  assert.equal(jobs()[0].status, 'cancelled')
  assert.equal(jobs().length, 2)
  assert.deepEqual(traffic, [])
})

async function gated(t: TestContext, chain = false) {
  const ctx = await fixture(t)
  const { env, admin, open } = ctx
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  if (chain) {
    const flow = structuredClone(env.store.state.flows[0])
    const start = flow.nodes.find((n) => n.type === 'trigger')!
    const call = flow.nodes.find((n) => n.type === 'capability')!
    flow.nodes = [{ ...start, value: 'order.refund' }]
    flow.edges = []
    let source = start.id
    for (const [n, value] of ['order.query', capabilityId, 'order.query'].entries()) {
      const target = 'op' + n
      flow.nodes.push({ ...call, id: target, value, x: 200 + n * 150 })
      flow.edges.push({ id: 'edge' + n, source, target })
      source = target
    }
    await admin.call('/flows', flow)
    await admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  }
  const user = await open()
  await user.send()
  if (!chain) await user.send(inquiry)
  const lookup = user.jobs().find((j) => j.capabilityId === 'order.query' && !j.dependsOn)!
  assert.equal(lookup.status, 'waiting_approval')
  return { ...ctx, ...user, lookup }
}

test('本会话回执必须由服务端读取，拒绝端侧登记后仍可重启审批并准确关联', async (t) => {
  const { admin, env, session, jobs, current, lookup, traffic } = await gated(t)
  const owner = session().intents.at(-1)!
  assert.equal(canReportOrderReceipt(lookup, owner, jobs()), false)
  await admin.call(path(lookup) + 'receipt', evidence(), 409)
  await env.reopenWorkspace()
  await admin.call(path(lookup) + 'approve', {})
  assert.equal(jobs()[0].attempts, 1)
  assert.equal(session().intents.at(-1)?.inquiryTaskId, current().id)
  assert.equal(session().intents.at(-1)?.inquiryResult, 'linked')
  assert.deepEqual(traffic, [])
})

test('查询→写入→查询只放行后查回执，前查由服务端执行，模拟仓库仅投递一次', async (t) => {
  const { admin, env, session, jobs, lookup, traffic, response, approve } = await gated(t, true)
  const owner = session().intents[0]
  assert.equal(canReportOrderReceipt(lookup, owner, jobs()), false)
  assert.equal(canReportOrderReceipt(jobs()[0], owner, jobs()), true)
  await admin.call(path(lookup) + 'receipt', evidence(), 409)
  await env.reopenWorkspace()
  await admin.call(path(lookup) + 'approve', {})
  assert.equal(jobs().at(-1)?.attempts, 1)
  response.body = good
  assert.equal((await approve()).status, 'completed')
  const tail = jobs()[0]
  const record = evidence()
  await admin.call(path(tail) + 'receipt', record)
  await admin.call(path(tail) + 'accept', review(record.receiptId))
  assert.equal(tail.attempts, 0)
  assert.equal(tail.status, 'completed')
  assert.equal(traffic.length, 1)
})

for (const mode of ['query', 'prerequisite', 'accepted', 'replacement']) {
  test('旧版持久化错误登记不能放行后续变更或错误归属，保留异常处理 ' + mode, async (t) => {
    const { admin, env, jobs, current, lookup, traffic, approve } = await gated(t, mode !== 'query')
    const record = evidence()
    const target = mode === 'replacement' ? current() : lookup
    const saved: Task = { ...target, receipt: { ...record, reportedAt: Date.now(), source: 'admin' } }
    if (mode === 'accepted') {
      saved.receipt!.review = 'accepted'
      saved.status = 'completed'
    }
    if (mode === 'replacement') saved.id += '-changed'
    env.store.close()
    const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
    try {
      db.prepare('UPDATE jobs SET id=?,body=? WHERE id=?').run(saved.id, JSON.stringify(saved), target.id)
    } finally {
      db.close()
    }
    await env.reopenWorkspace()
    if (mode === 'accepted') {
      await admin.call(path(current()) + 'receipt', evidence(), 409)
      assert.equal((await approve()).status, 'failed')
      assert.equal(current().attempts, 0)
    } else {
      await admin.call(path(saved) + 'receipt', record, 409)
      await admin.call(path(saved) + 'accept', review(record.receiptId), 409)
      await admin.call(path(saved) + 'reject', review(record.receiptId))
      assert.equal(jobs().find((j) => j.id === saved.id)?.receipt?.review, 'rejected')
    }
    await env.reopenWorkspace()
    assert.deepEqual(traffic, [])
    assert.ok(jobs().every((j) => !j.attempts))
  })
}
