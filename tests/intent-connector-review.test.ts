import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { phraseDefaults } from '../quality.ts'
import { responseText } from '../server/phrases.ts'
import { seed } from '../server/seed.ts'
import type { Message } from '../shared.ts'
import { fixture, good, note, orderId, other } from './connectorFixture.ts'

test('通用外部能力保留业务别名，异常回执不入库，同单别名和复述只派发一次', async (t) => {
  const { env, open, traffic, guest, admin } = await fixture(t)
  const { send, approve, jobs, current, session, path } = await open()
  await send('办理返款 ' + orderId)
  assert.equal(current().orderOperation, 'order.refund')
  await send('办理返款 ' + orderId)
  assert.equal(jobs().length, 1)
  const task = await approve()
  assert.equal(task.status, 'uncertain')
  assert.equal(task.attempts, 1)
  assert.equal(task.result, undefined)
  assert.equal(traffic[0].body.intent, 'service.credit')
  assert.equal(traffic[0].key, task.id)
  const receipt = session().messages.at(-1)!
  assert.equal(receipt.outcome, 'uncertain')
  assert.match(receipt.text, /SC20260518.*退款.*尚未确认/)
  assert.equal(receipt.card, undefined)
  assert.doesNotMatch(JSON.stringify(await guest.call('/state')), /SC20260519|已退款/)
  assert.ok(!env.store.state.events.some((e) => e.taskId === task.id && e.type === 'execution.completed'))
  await env.reopenWorkspace()
  await admin.call(path() + '/retry', {}, 400)
  await send()
  await send('退款刚才那笔')
  assert.equal(jobs().length, 1)
  assert.equal(traffic.length, 1)
  assert.match(session().messages.at(-1)!.text, /尚未确认/)
  assert.equal(env.store.state.orders![0].status, '未发货')
})

for (const outcome of ['executed', 'not_executed'] as const)
  test('人工核实 ' + outcome + ' 只接受同版本、同单的管理员决定，落盘后不重复操作', async (t) => {
    const { env, admin, guest, open, traffic } = await fixture(t)
    const operator = await env.account('operator')
    const staff = await env.account('agent')
    const { send, approve, path, review, current, jobs, session } = await open()
    await send()
    await approve()
    const url = path() + '/reconcile',
      input = { ...review(), outcome }
    for (const client of [operator, guest, staff]) await client.call(url, input, 403)
    await admin.call(url, { ...input, orderId: other }, 409)
    await admin.call(url, { ...input, updatedAt: input.updatedAt - 1 }, 409)
    for (const bad of [
      { note: '  ' },
      { note: 'A'.repeat(501) },
      { outcome: 'unknown' },
      { reviewer: 'other' },
    ])
      await admin.call(url, { ...input, ...bad }, 400)
    const decisions = await Promise.all([admin.request(url, input), admin.request(url, input)])
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409])
    await env.reopenWorkspace()
    const job = current()
    assert.equal(job.status, outcome === 'executed' ? 'completed' : 'failed')
    assert.equal(job.reconciliation!.note, note)
    assert.equal(job.reconciliation!.reviewer, 'admin')
    assert.match(job.reconciliation!.reason, /订单号不匹配/)
    const events = env.store.state.events.filter((e) => e.taskId === job.id)
    for (const type of [
      'execution.dispatched',
      'execution.uncertain',
      'execution.reconciled',
      'execution.' + job.status,
    ])
      assert.equal(events.filter((e) => e.type === type).length, 1, type)
    const receipts = session().messages.filter((m) => m.outcome)
    assert.deepEqual(
      receipts.map((m) => m.outcome),
      ['uncertain', outcome],
    )
    assert.equal(receipts[0].turnId, receipts[1].turnId)
    assert.equal(receipts[1].card, undefined)
    const customer = await guest.call('/state')
    assert.deepEqual(
      customer.sessions[0].messages.filter((m: Message) => m.outcome).map((m: Message) => m.outcome),
      ['uncertain', outcome],
    )
    assert.doesNotMatch(JSON.stringify(customer), /R-2468|SC20260519|订单号不匹配/)
    assert.doesNotMatch(JSON.stringify(await staff.call('/state')), /R-2468|订单号不匹配/)
    await admin.call(url, input, 409)
    await admin.call(path() + '/retry', {}, 400)
    await send()
    assert.equal(jobs().length, outcome === 'executed' ? 1 : 2)
    if (outcome === 'executed') assert.match(session().messages.at(-1)!.text, /经人工核实.*已执行/)
    else assert.equal(current().status, 'waiting_approval')
    assert.equal(traffic.length, 1)
  })

test('人工核实保存失败时，事件、回执与任务同事务回滚，旧版本仍能重试核实', async (t) => {
  const { env, admin, open, traffic } = await fixture(t)
  const { send, approve, path, review, current, session } = await open()
  await send()
  await approve()
  const url = path() + '/reconcile',
    input = review()
  const before = structuredClone(current())
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER fail_reconcile BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.reconciled' BEGIN SELECT RAISE(ABORT,'test_reconcile_failed'); END",
    )
    assert.ok((await admin.request(url, input)).status >= 400)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_reconcile')
    db.close()
  }
  assert.deepEqual(current(), before)
  await env.reopenWorkspace()
  assert.equal(current().status, 'uncertain')
  assert.ok(!session().messages.some((m) => m.outcome === 'executed'))
  assert.ok(!env.store.state.events.some((e) => e.type === 'execution.reconciled'))
  await admin.call(url, input)
  assert.equal(current().status, 'completed')
  assert.equal(traffic.length, 1)
})

test('幂等订单遇到断流、202、204 和矛盾数据仍等待核实，不自动重发', async (t) => {
  const { open, traffic, response, env } = await fixture(t)
  for (const [code, body] of [
    [0, null],
    [202, good],
    [204, null],
    [200, { message: 'ok' }],
    [200, { message: '已提交' }],
    [500, null],
    [200, { ...good, data: { ok: false } }],
    [200, { ...good, message: '退款尚未执行' }],
  ] as const) {
    const before = traffic.length
    Object.assign(response, { code, body })
    const { send, approve, current } = await open()
    await send()
    const job = await approve()
    assert.equal(job.status, 'uncertain', String(code))
    assert.equal(job.attempts, 1)
    await env.reopenWorkspace()
    assert.equal(current().status, 'uncertain')
    assert.equal(traffic.length, before + 1)
  }
})

test('保存中的外部回执重启复验，错误单号不能变成完成，不能恢复外发', async (t) => {
  const { open, traffic, env } = await fixture(t)
  for (const status of ['running', 'verifying']) {
    const { send, current, session } = await open()
    await send()
    Object.assign(current(), {
      status,
      attempts: 1,
      approvedAt: Date.now(),
      feedback: true,
      ...(status === 'verifying' && { result: { ...good, orderId: other } }),
    })
    env.store.save(true)
    await env.reopenWorkspace()
    assert.equal(current().status, 'uncertain')
    assert.equal(current().result, undefined)
    assert.equal(session().messages.at(-1)!.outcome, 'uncertain')
    assert.equal(traffic.length, 0)
  }
})

test('审批提示检查插值后的服务名、固定单号与成功断言，保留真实等待原因', () => {
  const agent = seed(false).agents[0],
    reason = '该操作需人工审批，尚未执行。'
  for (const approval of [
    '{service}成功。{reason}',
    '已完成{service}。{reason}',
    '订单 SC20260519 · {service} · {reason}',
    'We completed your request for {service}. {reason}',
  ]) {
    const actual = responseText(
      { ...agent, phrases: { ...phraseDefaults, approval } },
      { name: '测试' },
      'approval',
      reason,
      '申请退款',
    )
    assert.equal(actual, '申请退款 · ' + reason)
  }
})

test('历史业务别名也须核对拒绝与补号原话，重启批准前拦截', async (t) => {
  const { env, open, traffic } = await fixture(t)
  const { send, session, current, approve } = await open()
  await send('办理返款 ' + orderId)
  session().messages[0].text = '不要退款 ' + orderId
  current().input.text = '办理返款 ' + other
  await env.reopenWorkspace()
  const job = await approve()
  assert.equal(job.status, 'failed')
  assert.equal(job.attempts, 0)
  assert.deepEqual(traffic, [])
})

test('改址只复用最近确认的地址，换址再改回旧址必须有新审批', async (t) => {
  const { env, open, admin, cap, traffic, response } = await fixture(t)
  await admin.call('/capabilities', {
    ...cap,
    id: 'warehouse.address',
    name: '改址',
    url: cap.url.replace('/refund', '/address'),
  })
  const agent = env.store.state.agents[0]
  await admin.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, 'warehouse.address'] })
  await admin.call('/rules', {
    ...env.store.state.rules.find((r) => r.type === 'order.address'),
    capabilityId: 'warehouse.address',
  })
  const { send, jobs } = await open()
  const a = '上海市金星路8号',
    b = '北京市朝阳路19号'
  for (const [index, address] of [a, b, a].entries()) {
    const text = '修改收货地址为' + address + ' ' + orderId
    await send(text)
    assert.equal(jobs().length, index + 1)
    const job = jobs()[0]
    assert.equal(job.status, 'waiting_approval')
    response.body = { orderId, operation: 'address', status: '地址已更新', address }
    await admin.call('/tasks/' + job.id + '/approve', {})
    const end = Date.now() + 5000
    while (jobs()[0].status !== 'completed' && Date.now() < end) await delay(10)
    assert.equal(job.status, 'completed')
    await send(text)
    assert.equal(jobs().length, index + 1)
  }
  assert.deepEqual(
    traffic.map((call) => call.body.address),
    [a, b, a],
  )
})
