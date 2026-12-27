import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task, Session } from '../shared.ts'
import { fixture, good, orderId as a, other as b, capabilityId } from './connectorFixture.ts'

const withdraw = '请撤回 ' + a + ' 的退款申请'
const clarify = '撤回上一笔退款申请'
const latest = (s: Session) => s.messages.findLast((m) => m.role === 'user')!
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('未等到目标任务或回执')
}
async function setup(t: TestContext) {
  const f = await fixture(t)
  f.response.body = good
  async function open() {
    const v = await f.open()
    await v.send()
    const jobId = v.current().id
    const path = '/tasks/' + jobId + '/'
    const sessionPath = '/sessions/' + v.id + '/'
    const job = () => v.jobs().find((j) => j.id === jobId)!
    const row = async (caller = f.admin): Promise<Task> =>
      (await caller.call('/state')).tasks.find((j: Task) => j.id === jobId)
    const snapshot = async () => ({ withdrawalChoiceId: (await row()).withdrawalChoiceVersion ?? null })
    const take = () => f.guest.call(sessionPath + 'takeover', {})
    const resume = () => f.admin.call(sessionPath + 'resume', {})
    return { ...v, jobId, path, sessionPath, job, row, snapshot, take, resume }
  }
  return { ...f, open }
}

test('人工期间客户撤回只提示对应退款，员工可定位来源，SSE、刷新和重启版本一致', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  await v.send('申请退款 ' + b)
  await v.send('取消订单 ' + a)
  await v.take()
  await v.send('您好，我想问下进度')
  const old = await v.snapshot()
  const operator = await f.env.account('operator')
  const stream = await operator.events()
  try {
    await stream.read()
    await v.send(withdraw)
    const m = latest(v.session())
    assert.ok(m.caseInfo?.humanOnly)
    assert.equal(v.session().messages.at(-1)?.id, m.id)
    assert.equal(
      v.session().intents.some((i) => i.messageId === m.id),
      false,
    )
    const row = await v.row()
    assert.deepEqual(row.withdrawalChoice, { human: true, messageId: m.id, at: m.createdAt })
    assert.notEqual(row.withdrawalChoiceVersion, old.withdrawalChoiceId)
    assert.deepEqual((await v.row(operator)).withdrawalChoice, row.withdrawalChoice)
    for (;;) {
      const { data } = await stream.read()
      if (!data.sessions?.some((s: Session) => s.id === v.id && s.messages.some((x) => x.id === m.id)))
        continue
      assert.deepEqual(
        data.tasks.filter((j: Task) => j.withdrawalChoice).map((j: Task) => j.id),
        [v.jobId],
      )
      break
    }
    assert.equal(v.job().withdrawalChoice, undefined)
    for (const reader of [f.guest, await f.env.account('agent')])
      assert.doesNotMatch(
        JSON.stringify(await reader.call('/state')),
        /withdrawalChoice|reviewedWithdrawal|humanOnly/,
      )
    for (const body of [{}, old]) await f.admin.call(v.path + 'approve', body, 409)
  } finally {
    await stream.cancel()
  }
  const current = await v.snapshot()
  await f.env.reopenWorkspace()
  assert.deepEqual(await v.snapshot(), current)
  assert.equal(f.traffic.length, 0)
  await f.admin.call(v.path + 'approve', current)
  await until(() => v.job().status === 'completed')
  assert.deepEqual(
    f.traffic.map((x) => [x.key, x.body.orderId]),
    [[v.jobId, a]],
  )
  assert.equal(v.jobs().filter((j) => j.status === 'waiting_approval').length, 2)
  assert.ok(
    f.env.store.state.events.some(
      (e) =>
        e.taskId === v.jobId &&
        e.type === 'task.control' &&
        e.data.reviewedWithdrawal === current.withdrawalChoiceId,
    ),
  )
})

test('人工改口使已打开的批准和取消均失效，员工回复不改变客户版本，交还后明确保留才关闭核实', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  await v.take()
  await v.send(withdraw)
  const first = await v.snapshot()
  await f.admin.call(v.sessionPath + 'messages', { text: '我会核实您要求撤回的申请' })
  assert.deepEqual(await v.snapshot(), first)
  await v.send('等等，先保留')
  const second = await v.snapshot()
  assert.notEqual(first.withdrawalChoiceId, second.withdrawalChoiceId)
  for (const action of ['approve', 'cancel']) await f.admin.call(v.path + action, first, 409)
  assert.equal(v.job().status, 'waiting_approval')
  await f.admin.call(v.sessionPath + 'pause', {})
  await v.resume()
  await v.send('保留原申请')
  assert.match(v.session().messages.at(-1)!.text, /已确认保留原申请/)
  await f.env.reopenWorkspace()
  assert.equal((await v.row()).withdrawalChoice, undefined)
  await f.admin.call(v.path + 'approve', second, 409)
  await f.admin.call(v.path + 'approve', await v.snapshot())
  await until(() => v.job().status === 'completed')
  assert.equal(f.traffic.length, 1)
})

test('接管前已追问的补号仅提示核实，交还后再发裸号不执行，明确撤回才撤', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  await v.send('退款 ' + b)
  await v.send(clarify)
  const origin = latest(v.session())
  await v.take()
  await v.send(a)
  assert.equal((await v.row()).withdrawalChoice?.previous?.messageId, origin.id)
  await v.resume()
  await v.send(a)
  assert.equal(v.job().status, 'waiting_approval')
  assert.ok((await v.row()).withdrawalChoice?.human)
  await v.send('请撤回 ' + a)
  assert.equal(v.job().status, 'cancelled')
  assert.equal(v.job().withdrawalRequest?.messageId, latest(v.session()).id)
  assert.equal(v.jobs().find((j) => j.input.orderId === b)?.status, 'waiting_approval')
  assert.equal(f.traffic.length, 0)
})

test('旧补号与人工消息均可追溯，进度与撤回连续两次更新，恢复 AI 后首条明确决定可办理', async (t) => {
  const f = await setup(t)
  for (const answer of ['请撤回 ' + a, '不撤了']) {
    const v = await f.open()
    await v.send(clarify)
    const s = v.session(),
      q = latest(s)
    delete q.caseInfo!.orderClarification!.sourceId
    const id = randomUUID(),
      createdAt = Date.now()
    s.messages.push({ id, role: 'user', text: '我说的就是 ' + a, createdAt, caseInfo: {} })
    s.intents.push({
      id: randomUUID(),
      messageId: id,
      createdAt,
      type: 'unknown',
      status: 'unknown',
      risk: 'low',
      confidence: 0,
      revision: 1,
      entities: {},
    })
    f.env.store.save(true)
    await f.env.reopenWorkspace()
    const before = await v.snapshot()
    await v.take()
    await v.send('进度呢')
    const seen = await v.snapshot()
    assert.notEqual(before.withdrawalChoiceId, seen.withdrawalChoiceId)
    await v.send(withdraw)
    const fresh = await v.row()
    assert.notEqual(fresh.withdrawalChoiceVersion, seen.withdrawalChoiceId)
    assert.equal(fresh.withdrawalChoice?.previous?.answer?.messageId, id)
    assert.equal(fresh.withdrawalChoice?.previous?.messageId, q.id)
    await f.admin.call(v.path + 'approve', seen, 409)
    await v.resume()
    await v.send(answer)
    assert.equal(v.job().status, answer.startsWith('请') ? 'cancelled' : 'waiting_approval')
    assert.equal((await v.row()).withdrawalChoice, undefined)
  }
  assert.equal(f.traffic.length, 0)
})

test('否定、进度、条件、残号、其他业务与员工原话均不误拦正常投递', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  await v.take()
  await f.admin.call(v.sessionPath + 'messages', { text: withdraw })
  for (const word of [
    '申请退款 ' + a,
    '别撤回 ' + a,
    '我没有要求撤回 ' + a,
    '如果撤回 ' + a + ' 有费用吗？',
    '请撤回 SC20260',
    '撤回消息 ' + a,
    '请撤回 ' + b,
    '请撤回 ' + a + ' 的取消订单申请',
    a + ' 退款撤回了吗？',
    '我想查一下退款 ' + a + ' 的进度',
    'Please do not withdraw my refund for ' + a,
  ]) {
    await v.send(word)
    assert.equal((await v.row()).withdrawalChoice, undefined, word)
  }
  await f.admin.call(v.path + 'approve', {})
  await until(() => v.job().status === 'completed')
  assert.equal(f.traffic.length, 1)
})

test('同单退款和取消并存，人工提出两项撤回，交还后分开解决，不串用版本', async (t) => {
  const f = await setup(t),
    v = await f.open()
  await v.send('取消订单 ' + a)
  const other = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
  const second = async (): Promise<Task> =>
    (await f.admin.call('/state')).tasks.find((j: Task) => j.id === other.id)
  await v.take()
  await v.send(withdraw)
  assert.equal((await second()).withdrawalChoice, undefined)
  await v.send('请撤回 ' + a + ' 的取消订单申请')
  const item = await second()
  assert.ok(item.withdrawalChoice?.human)
  assert.ok((await v.row()).withdrawalChoice?.human)
  await f.admin.call(v.path + 'approve', { withdrawalChoiceId: item.withdrawalChoiceVersion }, 409)
  await v.resume()
  await v.send('保留原申请')
  assert.ok((await v.row()).withdrawalChoice?.human)
  assert.ok((await second()).withdrawalChoice?.human)
  await v.send('请保留 ' + a + ' 的退款申请')
  assert.equal((await v.row()).withdrawalChoice, undefined)
  assert.ok((await second()).withdrawalChoice?.human)
  await v.send('请撤回 ' + a + ' 的取消订单申请')
  assert.equal((await second()).status, 'cancelled')
  assert.equal(v.job().status, 'waiting_approval')
  assert.equal(f.traffic.length, 0)
})

test('DSL 已批准后在等待阶段收到人工撤回，跨重启到期仍需复核同一任务', async (t) => {
  const f = await setup(t)
  const flow = {
    id: 'manual-wait',
    name: '先等再退',
    enabled: true,
    nodes: [
      { id: 'entry', type: 'trigger', value: 'order.refund', label: '退款', x: 0, y: 0 },
      { id: 'later', type: 'wait', value: '5000', label: '等待', x: 200, y: 0 },
      { id: 'write', type: 'capability', value: capabilityId, label: '退款', x: 400, y: 0 },
    ],
    edges: [
      { id: 'first', source: 'entry', target: 'later' },
      { id: 'last', source: 'later', target: 'write' },
    ],
  }
  await f.admin.call('/flows', flow)
  await f.admin.call('/agents', { ...f.env.store.state.agents[0], flowId: flow.id })
  const v = await f.open()
  assert.equal(v.job().waitMs, 5000)
  await f.admin.call(v.path + 'approve', {})
  assert.equal(v.job().status, 'queued')
  await v.take()
  await v.send(withdraw)
  const before = await v.snapshot()
  assert.ok(before.withdrawalChoiceId)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 6000)
  await f.env.reopenWorkspace()
  await until(() => v.job().status !== 'queued')
  assert.equal(v.job().status, 'waiting_approval')
  assert.equal(v.job().approvedAt, undefined)
  assert.equal(v.job().attempts, 0)
  assert.equal(f.traffic.length, 0)
  assert.deepEqual(await v.snapshot(), before)
  await f.admin.call(v.path + 'approve', before)
  await until(() => v.job().status === 'completed')
  assert.deepEqual(
    f.traffic.map((x) => x.key),
    [v.jobId],
  )
})

test('模拟延迟期间已启动的退款在真正发出前复核，原窗口不能放行，员工可以停止', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  v.session().simulation = { delayMs: 950, fail: false }
  await f.admin.call(v.path + 'approve', {})
  await until(() => v.job().status === 'running')
  await v.take()
  await v.send(withdraw)
  assert.ok((await v.row()).withdrawalChoice?.human)
  await until(() => v.job().status !== 'running')
  assert.equal(v.job().status, 'waiting_approval')
  await f.admin.call(v.path + 'approve', {}, 409)
  await f.admin.call(v.path + 'cancel', await v.snapshot())
  assert.equal(v.job().status, 'cancelled')
  assert.equal(f.traffic.length, 0)
})

test('外部已收件时保留真实不确定结果，人工改口使旧核实失效，不产生第二次投递', async (t) => {
  const f = await setup(t),
    v = await f.open()
  let release!: () => void
  f.response.wait = new Promise<void>((resolve) => (release = resolve))
  f.response.code = 202
  await f.admin.call(v.path + 'approve', {})
  try {
    await until(() => f.traffic.length === 1)
    await v.take()
    await v.send(withdraw)
    assert.equal(v.job().status, 'running')
    assert.ok((await v.row()).withdrawalChoice?.human)
  } finally {
    release()
  }
  await until(() => v.job().status === 'uncertain')
  const review = v.review()
  const seen = await v.snapshot()
  assert.ok(seen.withdrawalChoiceId)
  await v.send('其实我想保留')
  await f.env.reopenWorkspace()
  await f.admin.call(v.path + 'reconcile', review, 409)
  await f.admin.call(v.path + 'reconcile', { ...review, ...seen }, 409)
  await f.admin.call(v.path + 'reconcile', { ...review, ...(await v.snapshot()) })
  assert.equal(v.job().status, 'completed')
  assert.equal(v.job().attempts, 1)
  assert.equal(v.job().withdrawalRequest, undefined)
  assert.equal(f.traffic.length, 1)
})

test('明确失败的重试也要核实人工提示，重试后的批准不能借用前次确认', async (t) => {
  const f = await setup(t),
    v = await f.open()
  f.response.body = { ...good, success: false, status: 'rejected' }
  assert.equal((await v.approve()).status, 'failed')
  await v.take()
  await v.send(withdraw)
  const review = await v.snapshot()
  await f.admin.call(v.path + 'retry', {}, 409)
  await f.admin.call(v.path + 'retry', review)
  assert.equal(v.job().status, 'waiting_approval')
  await v.send('我刚才说的是退款')
  await f.admin.call(v.path + 'approve', review, 409)
  assert.equal(f.traffic.length, 1)
  f.response.body = good
  await f.admin.call(v.path + 'approve', await v.snapshot())
  await until(() => v.job().status === 'completed')
  assert.deepEqual(
    f.traffic.map((x) => x.key),
    [v.jobId, v.jobId],
  )
})

test('新的退款申请不能继承更早的人工撤回，重复原话只影响发言前已存在的申请', async (t) => {
  const f = await setup(t),
    v = await f.open()
  await v.take()
  await v.send(withdraw)
  await f.admin.call(v.path + 'cancel', await v.snapshot())
  await v.resume()
  await v.send('我确认重新申请退款 ' + a)
  const fresh = v.jobs().find((j) => j.capabilityId === capabilityId && j.id !== v.jobId)!
  assert.equal(fresh.status, 'waiting_approval')
  const read = async (): Promise<Task> =>
    (await f.admin.call('/state')).tasks.find((j: Task) => j.id === fresh.id)
  assert.equal((await read()).withdrawalChoice, undefined)
  await v.take()
  await v.send(withdraw)
  assert.equal((await read()).withdrawalChoice?.messageId, latest(v.session()).id)
  assert.equal(f.traffic.length, 0)
})

test('人工分句按各自单号核实，跨标点补号、无标点口述与同号不同操作均保留指向', async (t) => {
  const f = await setup(t)
  for (const [text, order, which] of [
    ['订单 ' + a + '，退款申请撤回', a, capabilityId],
    ['退款申请请撤回，订单号 ' + a, a, capabilityId],
    ['请撤回 ' + b + ' 的退款申请！' + a + ' 的进度呢？', b, capabilityId],
    ['不要撤回 ' + a + ' 只撤回 ' + b, b, capabilityId],
    ['请保留 ' + a + ' 另外撤回 ' + b + ' 的退款申请', b, capabilityId],
    [a + ' 退款申请保留，取消订单申请撤回', a, 'order.cancel'],
    [a + ' 的取消订单申请不撤回，撤回退款申请', a, capabilityId],
    ['订单号 ' + a + '，只撤回取消订单申请', a, 'order.cancel'],
  ]) {
    const v = await f.open()
    await v.send('退款 ' + b)
    await v.send('取消订单 ' + a)
    await v.take()
    await v.send(text)
    const rows: Task[] = (await f.admin.call('/state')).tasks.filter((j: Task) => j.sessionId === v.id)
    const warned = rows.filter((j) => j.withdrawalChoice?.human)
    assert.deepEqual(
      warned.map((j) => [j.input.orderId, j.capabilityId]),
      [[order, which]],
      text,
    )
    assert.ok(rows.every((j) => j.status === 'waiting_approval' && !j.attempts))
  }
  assert.equal(f.traffic.length, 0)
})

test('明确保留原退款申请只解除该业务的核实，绝不把失败说成成功或自动重试', async (t) => {
  const f = await setup(t)
  f.response.body = { ...good, success: false, status: 'rejected' }
  const v = await f.open()
  assert.equal((await v.approve()).status, 'failed')
  await v.take()
  await v.send(withdraw)
  const prior = await v.snapshot()
  assert.ok(prior.withdrawalChoiceId)
  await f.env.reopenWorkspace()
  await v.resume()
  await v.send('保留原退款申请')
  assert.match(v.session().messages.at(-1)!.text, /确认保留.*已失败.*没有重试/)
  assert.equal(v.job().status, 'failed')
  assert.equal((await v.row()).withdrawalChoice, undefined)
  await f.admin.call(v.path + 'retry', prior, 409)
  assert.equal(f.traffic.length, 1)
})
