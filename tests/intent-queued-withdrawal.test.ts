import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Task } from '../shared.ts'
import { fixture, orderId as a, other as b, capabilityId, good } from './connectorFixture.ts'

const withdraw = '请撤回' + b + '的退款申请，'
const keep = '保留' + a + '的退款申请'
async function setup(t: TestContext, manual = false, paused = false) {
  const f = await fixture(t)
  f.response.body = good
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const flow = {
    id: 'wait-order',
    name: '延时退款',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', value: 'order.refund', label: '退款', x: 0, y: 0 },
      { id: 'later', type: 'wait', value: '5000', label: '等待', x: 200, y: 0 },
      { id: 'write', type: 'capability', value: capabilityId, label: '提交', x: 400, y: 0 },
    ],
    edges: [
      { id: 'a', source: 'start', target: 'later' },
      { id: 'b', source: 'later', target: 'write' },
    ],
  }
  await f.admin.call('/flows', flow)
  await f.admin.call('/agents', { ...f.env.store.state.agents[0], flowId: flow.id })
  const v = await f.open()
  const path = '/sessions/' + v.id
  await v.send()
  await v.send('退款 ' + b)
  const ids = v
    .jobs()
    .toReversed()
    .map((j) => j.id)
  assert.equal(ids.length, 2)
  async function rows() {
    const { tasks } = await f.admin.call('/state')
    return ids.map((id) => tasks.find((j: Task) => j.id === id) as Task)
  }
  const act = (i: number, action: string, body = {}, code = 200) =>
    f.admin.call('/tasks/' + ids[i] + '/' + action, body, code)
  for (const i of [0, 1]) {
    await act(i, 'approve')
    if (paused) await act(i, 'pause')
  }
  if (manual) {
    await f.guest.call(path + '/takeover', {})
    for (const id of [a, b]) await v.send('请撤回' + id + '的退款申请')
    await f.admin.call(path + '/resume', {})
  }
  const before = await rows()
  assert.ok(
    before.every(
      (j) =>
        j.status === (paused ? 'paused' : 'queued') &&
        j.approvedAt &&
        !j.attempts &&
        !!j.withdrawalChoice?.human === manual,
    ),
  )
  const clientMessageId = randomUUID()
  const post = (text: string, code = 200) => f.guest.call(path + '/messages', { text, clientMessageId }, code)
  const accepted = () => v.session().messages.find((m) => m.clientMessageId === clientMessageId)
  async function restart() {
    now += 6000
    await f.env.reopenWorkspace()
  }
  async function completed() {
    for (let n = 0; n < 300 && !v.jobs().some((j) => j.id === ids[0] && j.status === 'completed'); n++)
      await sleep(10)
    assert.deepEqual(
      (await rows()).map((j) => j.status),
      ['completed', 'cancelled'],
    )
    assert.deepEqual(
      f.traffic.map((x) => [x.key, x.body.orderId]),
      [[ids[0], a]],
    )
  }
  return { ...f, ...v, act, rows, before, post, accepted, restart, completed }
}

for (const paused of [false, true]) {
  const mode = paused ? '暂停' : '排队'
  test(mode + '的两笔退款在同一条客户原话内撤回，跨到期重启不派发', async (t) => {
    const f = await setup(t, false, paused)
    const text = withdraw + '撤回' + a + '的退款申请'
    await f.post(text)
    await f.restart()
    assert.deepEqual(await f.post(text), { ok: true, duplicate: true })
    assert.equal(f.jobs().length, 2)
    for (const [i, j] of (await f.rows()).entries()) {
      assert.equal(j.status, 'cancelled')
      assert.equal(j.attempts, 0)
      assert.equal(j.approvedAt, f.before[i].approvedAt)
      assert.equal(j.withdrawalRequest?.messageId, f.accepted()!.id)
    }
    assert.equal(f.traffic.length, 0)
  })
  test(mode + '的保留项无异议时延续原审批和时序，仅该单执行一次', async (t) => {
    const f = await setup(t, false, paused)
    await f.post(withdraw + keep)
    const [left, right] = await f.rows()
    assert.equal(right.status, 'cancelled')
    assert.equal(left.status, f.before[0].status)
    assert.equal(left.approvedAt, f.before[0].approvedAt)
    const reply = f.session().messages.at(-1)!.text
    assert.match(reply, new RegExp(a + '.*保留.*' + (paused ? '暂停' : '排队')))
    assert.doesNotMatch(reply, /仍需审批/)
    assert.equal(f.traffic.length, 0)
    await f.restart()
    if (paused) await f.act(0, 'resume')
    await f.completed()
  })
  test(mode + '时明确保留有人工异议的申请必须复审，旧凭据失效且不自动恢复', async (t) => {
    const f = await setup(t, true, paused)
    await f.post(withdraw + keep)
    await f.restart()
    const [left, right] = await f.rows()
    assert.equal(right.status, 'cancelled')
    assert.equal(left.status, paused ? 'paused' : 'waiting_approval')
    assert.equal(left.approvedAt, undefined)
    assert.equal(left.withdrawalChoiceVersion, 'retained:' + f.accepted()!.id)
    const approval = { withdrawalChoiceId: left.withdrawalChoiceVersion }
    const action = paused ? 'resume' : 'approve'
    const stale = await f.act(0, action, { withdrawalChoiceId: f.before[0].withdrawalChoiceVersion }, 409)
    assert.equal(stale.errorCode, 'withdrawal_stale')
    assert.equal(stale.currentVersion, left.withdrawalChoiceVersion)
    assert.match(stale.error, /状态已变化/)
    if (paused) await f.act(0, 'resume', approval)
    assert.equal((await f.rows())[0].status, 'waiting_approval')
    assert.equal(f.traffic.length, 0)
    await f.act(0, 'approve', approval)
    await f.completed()
  })
}
test('人工异议未决的409提供稳定错误码与当前版本，且不改变任务', async (t) => {
  const f = await setup(t, true)
  const [before] = await f.rows()
  const response = await f.act(0, 'approve', {}, 409)
  assert.equal(response.errorCode, 'withdrawal_human_pending')
  assert.equal(response.currentVersion, before.withdrawalChoiceVersion ?? null)
  assert.deepEqual((await f.rows())[0], before)
  assert.equal(f.traffic.length, 0)
})

test('人工交还后保留项缺号，只有明确拒绝的退款受阻，旧审批不能放行', async (t) => {
  const f = await setup(t, true, true)
  await f.post(withdraw + '保留取消订单申请')
  await f.restart()
  const [left, right] = await f.rows()
  assert.equal(left.status, 'paused')
  assert.equal(left.approvedAt, f.before[0].approvedAt)
  assert.equal(right.status, 'waiting_approval')
  assert.equal(right.approvedAt, undefined)
  assert.equal(right.refundWithdrawalSource?.messageId, f.accepted()!.id)
  await f.act(1, 'approve', { withdrawalChoiceId: right.withdrawalChoiceVersion }, 409)
  assert.equal(f.traffic.length, 0)
})
test('撤回和复审与输入一起回滚，同一请求重投后生效', async (t) => {
  const f = await setup(t, true)
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  db.exec(
    `CREATE TRIGGER reject_review BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.approval_invalidated' BEGIN SELECT RAISE(ABORT,'reject_review'); END`,
  )
  await f.post(withdraw + keep, 400)
  db.exec('DROP TRIGGER reject_review')
  assert.equal(f.accepted(), undefined)
  assert.deepEqual(await f.rows(), f.before)
  await f.post(withdraw + keep)
  await f.restart()
  assert.deepEqual(
    (await f.rows()).map((j) => j.status),
    ['waiting_approval', 'cancelled'],
  )
  assert.equal(f.traffic.length, 0)
})

test('同业务缺号无法确定保留对象，保持暂停与两份异议，避免推断授权', async (t) => {
  const f = await setup(t, true, true)
  await f.post(withdraw + '保留退款申请')
  await f.restart()
  assert.ok(
    (await f.rows()).every(
      (j) =>
        j.status === 'paused' &&
        j.withdrawalChoice?.human &&
        !j.withdrawalRequest &&
        !j.refundWithdrawalSource,
    ),
  )
  assert.match(f.session().messages.at(-1)!.text, /完整订单号/)
  assert.equal(f.traffic.length, 0)
})
for (const text of [keep, '请' + keep + '和' + b + '的退款申请'])
  test(text + '不能自动放行旧批准', async (t) => {
    const f = await setup(t, true)
    await f.post(text)
    const [left, right] = await f.rows()
    assert.equal(left.status, 'waiting_approval')
    assert.equal(left.withdrawalChoiceVersion, 'retained:' + f.accepted()!.id)
    assert.equal(left.approvedAt, undefined)
    if (text === keep) {
      assert.equal(right.status, 'queued')
      assert.ok(right.withdrawalChoice?.human)
    } else {
      assert.equal(right.status, 'waiting_approval')
      assert.equal(right.withdrawalChoiceVersion, left.withdrawalChoiceVersion)
    }
    assert.equal(f.traffic.length, 0)
  })

test('传输前延迟期间客户撤回后改为保留，原批准失效，复审才可投递', async (t) => {
  const f = await fixture(t)
  f.response.body = good
  const v = await f.open()
  await v.send()
  const path = '/sessions/' + v.id
  const job = v.current()
  const staffRow = () =>
    f.admin.call('/state').then(({ tasks }) => tasks.find((j: Task) => j.id === job.id) as Task)
  v.session().simulation = { delayMs: 1400, fail: false }
  await f.admin.call(v.path() + '/approve', {})
  for (let n = 0; n < 100 && job.status === 'queued'; n++) await sleep(10)
  assert.equal(job.status, 'running')
  await f.guest.call(path + '/takeover', {})
  await v.send('请撤回' + a + '的退款申请')
  await f.admin.call(path + '/resume', {})
  await v.send(keep)
  assert.equal(f.traffic.length, 0)
  for (let n = 0; n < 400 && job.status === 'running'; n++) await sleep(10)
  const reviewed = await staffRow()
  assert.equal(f.traffic.length, 0)
  assert.equal(reviewed.status, 'waiting_approval')
  assert.equal(reviewed.approvedAt, undefined)
  assert.match(reviewed.withdrawalChoiceVersion!, /^retained:/)
  await f.admin.call(v.path() + '/approve', {}, 409)
  delete v.session().simulation
  await f.admin.call(v.path() + '/approve', { withdrawalChoiceId: reviewed.withdrawalChoiceVersion })
  for (let n = 0; n < 300 && v.current().status !== 'completed'; n++) await sleep(10)
  assert.equal(v.current().status, 'completed')
  assert.deepEqual(
    f.traffic.map((x) => x.key),
    [job.id],
  )
})

test('复审后暂停再重启，恢复时必须沿用本次审批对应的保留决定', async (t) => {
  const f = await setup(t, true)
  await f.post(withdraw + keep)
  const version = { withdrawalChoiceId: (await f.rows())[0].withdrawalChoiceVersion }
  await f.act(0, 'approve', {}, 409)
  await f.act(0, 'approve', version)
  await f.act(0, 'pause')
  await f.restart()
  assert.equal((await f.rows())[0].status, 'paused')
  await f.act(0, 'resume', version)
  await f.completed()
})
