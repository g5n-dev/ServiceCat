import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session, Task } from '../shared.ts'
import { inspectPlan, withdrawnApplication } from '../server/taskPlan.ts'
import { fixture, good, orderId as a, other as b, capabilityId } from './connectorFixture.ts'

const partial = '请撤回' + b + '的退款申请，保留取消订单申请'
const payload = (row: Task) => ({ withdrawalChoiceId: row.withdrawalChoiceVersion })

async function prepare(t: TestContext, chain = false) {
  const f = await fixture(t)
  if (chain) {
    const flow = structuredClone(f.env.store.state.flows[0])
    const trigger = flow.nodes.find((n) => n.type === 'trigger')!
    const call = flow.nodes.find((n) => n.type === 'capability')!
    flow.nodes = [
      { ...trigger, value: 'order.refund' },
      { ...trigger, id: 'other', value: '*' },
      { ...call, id: 'default', value: '' },
    ]
    flow.edges = [{ id: 'fallback', source: 'other', target: 'default' }]
    let source = trigger.id
    for (const [n, value] of ['order.query', capabilityId, 'order.query'].entries()) {
      const target = 'n' + n
      flow.nodes.push({ ...call, id: target, value, x: 200 * (n + 1) })
      flow.edges.push({ id: 'e' + n, source, target })
      source = target
    }
    await f.admin.call('/flows', flow)
    await f.admin.call('/agents', { ...f.env.store.state.agents[0], flowId: flow.id })
  }
  async function open() {
    const v = await f.open()
    await v.send()
    await v.send('退款 ' + b)
    const id = v.current().id
    const job = () => v.jobs().find((j) => j.id === id)!
    if (chain) {
      const head = v.jobs().find((j) => j.id === job().dependsOn)!
      await f.admin.call('/tasks/' + head.id + '/approve', {})
      assert.equal(head.status, 'completed')
    }
    assert.equal(job().input.orderId, b)
    assert.equal(job().status, 'waiting_approval')
    await v.send('取消订单 ' + a)
    await f.guest.call('/sessions/' + v.id + '/takeover', {})
    for (const x of [a + '的退款申请', b + '的退款申请', a + '的取消订单申请']) await v.send('请撤回' + x)
    await f.admin.call('/sessions/' + v.id + '/resume', {})
    const latest = () => v.session().messages.findLast((m) => m.role === 'user')!
    const row = async (client = f.admin): Promise<Task> =>
      (await client.call('/state')).tasks.find((j: Task) => j.id === id)
    const prior = await row()
    assert.ok(prior.withdrawalChoice?.human)
    assert.equal(prior.refundApplicationWithdrawn, undefined)
    const endpoint = '/tasks/' + id
    const refused = async (snapshot: Task) => {
      const res = await f.admin.call(endpoint + '/approve', payload(snapshot), 409)
      assert.match(JSON.stringify(res), /撤回退款/)
      assert.equal(job().status, 'waiting_approval')
      assert.equal(job().attempts, 0)
      assert.equal(job().approvedAt, undefined)
      assert.equal(
        f.env.store.state.events.some(
          (e) =>
            e.taskId === id &&
            (e.type === 'execution.approved' || (e.type === 'task.control' && e.data.action === 'approve')),
        ),
        false,
      )
      assert.equal(f.traffic.length, 0)
    }
    return {
      ...v,
      endpoint,
      job,
      row,
      prior,
      latest,
      refused,
      answer: () => v.session().messages.at(-1)!.text,
    }
  }
  return { ...f, open }
}

test('人工核实后新增明确撤回，过期和最新审批均在提交前拒绝，保留工作线程的独立阻断', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  await v.send(partial)
  const source = v.latest()
  assert.match(v.answer(), /不会执行.*尚未取消/)
  await f.env.reopenWorkspace()
  const row = await v.row()
  assert.notEqual(row.withdrawalChoiceVersion, v.prior.withdrawalChoiceVersion)
  assert.deepEqual(row.refundWithdrawalSource, { messageId: source.id, at: source.createdAt })
  assert.equal(row.withdrawalChoice?.messageId, v.prior.withdrawalChoice?.messageId)
  await f.admin.call(v.endpoint + '/approve', payload(v.prior), 409)
  await v.refused(row)
  const owner = v.session().intents.find((i) => i.id === row.intentId)
  assert.equal(inspectPlan(f.env.store.state, v.session(), owner, v.job()), withdrawnApplication)
  assert.deepEqual(
    v.jobs().map((j) => j.status),
    Array(3).fill('waiting_approval'),
  )
})

test('撤回与保留指令倒装、礼貌语、请求同义词均不能放行乙单', async (t) => {
  const f = await prepare(t)
  for (const text of [
    partial + '，谢谢',
    '请撤回' + b + '的退款申请，谢谢，保留取消订单申请',
    partial.replace(b, 'ＳＣ２０２６０５１９'),
    partial.replace(b, 'SC 20260519'),
    '保留取消订单申请，撤回S C 20260519的退款申请',
    '麻烦您' + partial.slice(1),
    '先' + partial.slice(1),
    '保留取消订单申请，谢谢，撤回' + b + '的退款申请',
    partial.replace('订单申请', '订单请求'),
    '保留取消订单请求，撤回' + b + '的退款申请',
    '撤回' + b + '的退款申请，其他申请先保留',
    '请撤回' + b + '的退款申请，SC20260520的退款保留',
    '撤回' + b + '的退款申请，取消订单申请请保留',
  ]) {
    const v = await f.open()
    await v.send(text)
    const row = await v.row()
    assert.equal(row.refundWithdrawalSource?.messageId, v.latest().id, text)
    await v.refused(row)
  }
  const direct = await f.open()
  await direct.send('请撤回' + b + '的退款申请，其他的不要动')
  assert.equal(direct.job().status, 'cancelled')
  assert.equal(direct.job().withdrawalRequest?.messageId, direct.latest().id)
  assert.equal(f.traffic.length, 0)
})

test('假设、询问和拒绝撤回不构成退款否决，逐项核实后仍能投递一次', async (t) => {
  const f = await prepare(t)
  f.response.body = { ...good, orderId: b }
  for (const text of [
    partial.replace(b, 'SC2026 0519'),
    '请不要撤回ＳＣ２０２６０５１９的退款申请，保留取消订单申请',
    '如果' + partial.slice(1),
    '我不同意' + partial.slice(1),
    '请不要' + partial.slice(1),
    partial + '可以吗？',
    '是否应该' + partial.slice(1) + '？',
  ]) {
    const v = await f.open()
    await v.send(text)
    const row = await v.row()
    assert.equal(row.refundWithdrawalSource, undefined, text)
    await f.admin.call(v.endpoint + '/approve', payload(row))
    const until = Date.now() + 4000
    while (v.job().status !== 'completed' && Date.now() < until) await delay(10)
    assert.equal(v.job().status, 'completed')
    assert.equal(v.job().attempts, 1)
  }
  assert.deepEqual(
    f.traffic.map((t) => t.body.orderId),
    Array(7).fill(b),
  )
})

test('SSE 同帧送达异议与阻断依据，访客和普通坐席不可见，追问不会改写来源', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  const operator = await f.env.account('operator'),
    agent = await f.env.account('agent')
  const stream = await operator.events()
  try {
    await stream.read()
    await v.send(partial)
    const m = v.latest()
    for (;;) {
      const { data } = await stream.read()
      if (!data.sessions?.some((s: Session) => s.id === v.id && s.messages.some((x) => x.id === m.id)))
        continue
      const row = data.tasks.find((j: Task) => j.id === v.job().id)
      assert.equal(row.withdrawalChoice.messageId, v.prior.withdrawalChoice?.messageId)
      assert.deepEqual(row.refundWithdrawalSource, { messageId: m.id, at: m.createdAt })
      break
    }
    for (const client of [agent, f.guest])
      assert.doesNotMatch(
        JSON.stringify(await client.call('/state')),
        /refundWithdrawalSource|refundApplicationWithdrawn|withdrawalChoice/,
      )
    await v.send(b + '的退款进度呢？')
    assert.match(v.answer(), /不会执行/)
    assert.equal((await v.row(operator)).refundWithdrawalSource?.messageId, m.id)
  } finally {
    await stream.cancel()
  }
})

test('耗时追问不虚构时限，不重复派单，不把待审批说成未匹配', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  await v.send(partial)
  const source = v.latest()
  for (const text of [
    '撤回' + b + '的退款申请需要多久？',
    b + '的退款申请撤回什么时候能生效？',
    '请问撤回订单' + b + '的退款申请需要几天？',
  ]) {
    await v.send(text)
    assert.ok(v.answer().includes(b))
    assert.match(v.answer(), /不会执行.*尚未取消.*无法确认/)
    assert.equal((await v.row()).refundWithdrawalSource?.messageId, source.id)
  }
  assert.equal(v.jobs().length, 3)
  await v.refused(await v.row())
})

test('拒绝保留已撤回的乙不妨碍同轮撤回甲，逐单说明实际结果', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  await v.send(partial)
  await v.send('保留' + b + '的退款申请，撤回' + a + '的退款申请')
  assert.match(v.answer(), /已撤回尚未执行/)
  assert.match(v.answer(), /不会执行/)
  assert.doesNotMatch(v.answer(), /已确认保留/)
  assert.equal(
    v.jobs().find((j) => j.input.orderId === a && j.capabilityId === capabilityId)?.withdrawalRequest
      ?.messageId,
    v.latest().id,
  )
  await v.refused(await v.row())
})

test('人工取消写盘失败后恢复阻断，核实取消仍引用原话，重新申请只执行新任务', async (t) => {
  const f = await prepare(t),
    v = await f.open()
  await v.send(partial)
  const m = v.latest()
  await v.send('请保留' + b + '的退款申请')
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER reject_close BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.cancelled' BEGIN SELECT RAISE(ABORT,'reject_close'); END",
    )
    assert.equal((await f.admin.request(v.endpoint + '/cancel', payload(await v.row()))).ok, false)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_close')
    db.close()
  }
  await f.env.reopenWorkspace()
  assert.equal(v.job().withdrawalRequest, undefined)
  await v.refused(await v.row())
  await f.admin.call(v.endpoint + '/cancel', payload(await v.row()))
  await f.env.reopenWorkspace()
  assert.equal(v.job().status, 'cancelled')
  assert.deepEqual(v.job().withdrawalRequest, { messageId: m.id, at: m.createdAt })
  await v.send('我确认重新申请退款 ' + b)
  assert.notEqual(v.current().id, v.job().id)
  f.response.body = { ...good, orderId: b }
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    f.traffic.map((t) => t.body.orderId),
    [b],
  )
  assert.equal(v.job().attempts, 0)
})

test('查单→外部退款→后查，保护期内无派发，取消只停止后继并保留前置结果', async (t) => {
  const f = await prepare(t, true),
    v = await f.open()
  const chain = () => {
    const write = v.job()
    const tasks = v.jobs().filter((j) => j.intentId === write.intentId)
    assert.equal(tasks.length, 3)
    return [tasks.find((j) => j.id === write.dependsOn)!, write, tasks.find((j) => j.dependsOn === write.id)!]
  }
  await v.send(partial)
  await v.refused(await v.row())
  assert.deepEqual(
    chain().map((j) => j.capabilityId),
    ['order.query', capabilityId, 'order.query'],
  )
  assert.equal(chain()[0].status, 'completed')
  assert.equal(chain()[2].attempts, 0)
  await f.admin.call(v.endpoint + '/cancel', payload(await v.row()))
  await f.env.reopenWorkspace()
  assert.deepEqual(
    chain().map((j) => j.status),
    ['completed', 'cancelled', 'cancelled'],
  )
  assert.deepEqual(
    chain().map((j) => j.attempts),
    [1, 0, 0],
  )
  assert.equal(f.traffic.length, 0)
})

test('同一退款的前查已完成，后继撤回落盘失败不能只关闭退款或留下孤立后查', async (t) => {
  const f = await prepare(t, true),
    v = await f.open()
  const tasks = () =>
    v
      .jobs()
      .filter((j) => j.intentId === v.job().intentId)
      .toReversed()
  const states = () =>
    tasks().map((j) => [j.capabilityId, j.status, j.attempts, j.withdrawalRequest?.messageId])
  const before = states()
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  try {
    db.exec(`CREATE TRIGGER fail_chain BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='execution.cancelled'
    AND EXISTS (SELECT 1 FROM events WHERE json_extract(body,'$.type')='execution.cancelled')
    BEGIN SELECT RAISE(ABORT,'blocked follow-up'); END`)
    const res = await f.guest.request('/sessions/' + v.id + '/messages', {
      text: '请撤回' + b + '的退款申请',
    })
    assert.equal(res.ok, false)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_chain')
    db.close()
  }
  await f.env.reopenWorkspace()
  assert.deepEqual(states(), before)
  await v.send('请撤回' + b + '的退款申请')
  assert.equal(v.job().status, 'cancelled')
  assert.equal(v.job().withdrawalRequest?.messageId, v.latest().id)
  assert.equal(tasks().find((t) => t.dependsOn === v.job().id)?.status, 'cancelled')
  assert.equal(tasks().find((t) => t.id === v.job().dependsOn)?.status, 'completed')
  assert.equal(f.traffic.length, 0)
})
