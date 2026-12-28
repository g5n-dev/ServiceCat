import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session, Task } from '../shared.ts'
import { capabilityId, fixture, good, orderId as a, other as b } from './connectorFixture.ts'

const ask = '撤回上一笔退款'
const source = (s: Session) => {
  const m = s.messages.findLast((m) => m.role === 'user')!
  return { messageId: m.id, at: m.createdAt }
}

test('澄清只影响原业务，SSE 连续推送进入和退出，过期批准跨重开仍不能执行', async (t) => {
  const { admin, guest, open, env, response, traffic } = await fixture(t)
  const v = await open()
  await v.send()
  const id = v.current().id
  await v.send('退款 ' + b)
  await v.send('取消订单 ' + a)
  const operator = await env.account('operator')
  const detail = async (client = admin): Promise<Task> =>
    (await client.call('/state')).tasks.find((j: Task) => j.id === id)
  const stream = await operator.events()
  const next = async (target: string) => {
    for (;;) {
      const { data } = await stream.read()
      if (data.sessions?.some((s: Session) => s.id === v.id && s.messages.some((m) => m.id === target)))
        return data.tasks as Task[]
    }
  }
  await stream.read()
  const path = '/tasks/' + id + '/approve'
  let version: string | undefined
  try {
    await v.send(ask)
    const link = source(v.session())
    const changes = await next(link.messageId)
    const rows = changes.filter((j) => j.withdrawalChoice)
    assert.equal(rows.length, 2)
    for (const j of rows) {
      assert.equal(j.capabilityId, capabilityId)
      assert.deepEqual(j.withdrawalChoice, link)
      assert.equal(j.withdrawalRequest, undefined)
    }
    assert.ok(v.jobs().every((j) => !j.withdrawalChoiceVersion && !j.withdrawalChoice))
    assert.deepEqual((await detail(operator)).withdrawalChoice, link)
    version = (await detail()).withdrawalChoiceVersion
    assert.ok(version)
    await admin.call(path, { withdrawalChoiceId: null }, 409)
    await v.send('营业时间')
    assert.deepEqual((await detail()).withdrawalChoice, link)
    await v.send('我不撤了')
    const cleared = await next(source(v.session()).messageId)
    const first = cleared.find((j) => j.id === id)!
    assert.equal(first.withdrawalChoice, undefined)
    assert.ok(first.withdrawalChoiceVersion)
    assert.notEqual(first.withdrawalChoiceVersion, version)
  } finally {
    await stream.cancel()
  }
  for (const reader of [guest, await env.account('agent')])
    assert.doesNotMatch(JSON.stringify(await reader.call('/state')), /withdrawalChoice/)
  await env.reopenWorkspace()
  for (const withdrawalChoiceId of [version, null]) await admin.call(path, { withdrawalChoiceId }, 409)
  assert.equal(traffic.length, 0)
  await v.send(ask)
  const informed = await detail()
  assert.ok(informed.withdrawalChoice)
  assert.notEqual(informed.withdrawalChoiceVersion, version)
  response.body = good
  await admin.call(path, { withdrawalChoiceId: informed.withdrawalChoiceVersion })
  for (let n = 0; n < 300 && v.jobs().find((j) => j.id === id)?.status !== 'completed'; n++) await delay(20)
  assert.equal(v.jobs().find((j) => j.id === id)?.status, 'completed')
  assert.deepEqual(
    traffic.map((row) => row.body.orderId),
    [a],
  )
})

test('只接受完整的指认或一撤一留，按发言记录目标、重开后只允许保留单投递', async (t) => {
  const { admin, open, env, traffic, response } = await fixture(t)
  response.body = { ...good, orderId: b }
  const ids = [] as string[]
  for (const reply of [
    '请撤回 ' + a,
    '订单 ' + a + ' 的那笔',
    '我只撤回 ' + a + '，保留 ' + b,
    '不是 ' + b + '，是 ' + a,
    a + ' 的退款申请撤回，' + b + ' 不动',
    a + ' 撤回，' + b + ' 不撤',
    '我说的就是 ' + a,
  ]) {
    const v = await open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    await v.send(reply)
    assert.equal(v.jobs().length, 2, reply)
    const drop = v.jobs().find((j) => j.input.orderId === a)!
    assert.equal(drop.status, 'cancelled', reply)
    assert.deepEqual(drop.withdrawalRequest, source(v.session()))
    assert.equal(drop.attempts, 0)
    const keep = v.jobs().find((j) => j.input.orderId === b)!
    assert.equal(keep.status, 'waiting_approval')
    ids.push(keep.id)
  }
  assert.equal(traffic.length, 0)
  await env.reopenWorkspace()
  for (const id of ids) await admin.call('/tasks/' + id + '/approve', {})
  for (let n = 0; n < 300 && traffic.length < ids.length; n++) await delay(20)
  assert.deepEqual(
    traffic.map((e) => e.body.orderId),
    ids.map(() => b),
  )
  assert.equal(new Set(traffic.map((e) => e.key)).size, ids.length)
})

test('拒绝、进度、取消指认均不撤回或重投，改口后裸号无效', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const reply of [
    a + ' 的退款先别撤',
    '不是 ' + a + ' 的退款申请',
    '退款 ' + a + ' 到哪一步了',
    a + ' 退款进度',
    '我没让你撤',
    '请退款 ' + a,
    '我要退款 ' + a,
    '我要申请退货 ' + a,
    '别操作',
    a + '申请退款不是要撤',
    '我想问一下退款 ' + a + ' 的进度',
    '不撤了',
    '我想了解退款 ' + a,
    '两笔都留着',
    '先别动',
    '我只是问问',
    '不是 ' + a,
    a + ' 的退款别取消',
  ]) {
    const v = await open()
    await v.send()
    await v.send('退款 ' + b)
    await v.send(ask)
    await v.send(reply)
    if (/进度|到哪一步/.test(reply))
      assert.equal(v.session().intents.at(-1)?.inquiryFor, 'order.refund', reply)
    await v.send(a)
    const jobs = v.jobs().filter((j) => j.capabilityId === capabilityId)
    assert.equal(jobs.length, 2, reply)
    assert.ok(
      jobs.every((j) => j.status === 'waiting_approval' && !j.withdrawalRequest),
      reply,
    )
  }
  assert.equal(traffic.length, 0)
})

test('待核实期间只记录明确回答，旧决定失效，无重复投递', async (t) => {
  const { open, admin, response, traffic, env } = await fixture(t)
  response.code = 202
  for (const reply of [a, '请撤回退款申请 ' + a]) {
    const v = await open()
    await v.send()
    assert.equal((await v.approve()).status, 'uncertain')
    const stale = v.review()
    await v.send(ask)
    assert.equal(v.current().withdrawalRequest, undefined)
    await v.send(reply)
    assert.deepEqual(v.current().withdrawalRequest, source(v.session()), reply)
    assert.match(v.session().messages.at(-1)!.text, /无法确认是否撤回/)
    const path = v.path() + '/reconcile'
    await env.reopenWorkspace()
    await admin.call(path, stale, 409)
    await admin.call(path, v.review())
    assert.equal(v.current().status, 'completed')
  }
  assert.equal(traffic.length, 2)
})

test('同单保留撤单申请并只撤回退款，未知单号或相互冲突的目标不能借号', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const [answer, withdraw] of [
    [a + ' 保留取消订单的申请，只撤回退款', true],
    ['请撤回 ' + a + '，保留 ' + a, false],
    ['撤回 ' + a + ' 和 ' + b, false],
    ['SC20260', false],
    ['请撤回 ' + b, false],
  ] as const) {
    const v = await open()
    await v.send()
    await v.send('申请取消订单 ' + a)
    await v.send(ask)
    await v.send(answer)
    assert.equal(v.jobs().length, 2, answer)
    assert.equal(v.current().status, withdraw ? 'cancelled' : 'waiting_approval', answer)
    assert.equal(v.jobs().find((j) => j.capabilityId === 'order.cancel')?.status, 'waiting_approval', answer)
  }
  assert.equal(traffic.length, 0)
})

test('超过八笔原申请，全部收到警示且只有明确选择的第九笔能撤回', async (t) => {
  const { admin, open, traffic } = await fixture(t)
  const v = await open()
  const ids = Array.from({ length: 9 }, (_, n) => 'SC202605' + (10 + n))
  for (const id of ids) await v.send('退款 ' + id)
  await v.send(ask)
  const data: Task[] = (await admin.call('/state')).tasks
  assert.equal(data.filter((j) => j.withdrawalChoice).length, 9)
  await v.send(ids[8])
  assert.equal(v.jobs().filter((j) => j.status === 'waiting_approval').length, 8)
  assert.equal(v.jobs().find((j) => j.input.orderId === ids[8])?.status, 'cancelled')
  assert.equal(traffic.length, 0)
})

test('旧澄清携带到插问后仍定位原句，未识别的补号提醒只给对应审批', async (t) => {
  const { admin, open, traffic } = await fixture(t)
  const v = await open()
  await v.send()
  await v.send('退款 ' + b)
  await v.send(ask)
  const original = source(v.session())
  await v.send('营业时间')
  for (const m of v.session().messages)
    if (m.caseInfo?.orderClarification) delete m.caseInfo.orderClarification.sourceId
  const projected = async () => (await admin.call('/state')).tasks as Task[]
  const old = await projected()
  assert.equal(old.filter((j) => j.withdrawalChoice).length, 2)
  for (const j of old)
    assert.deepEqual(j.withdrawalChoice, j.capabilityId === capabilityId ? original : undefined)
  // Model an imported, unresolved turn without dispatching a request.
  const s = v.session()
  const m = structuredClone(s.messages.findLast((m) => m.role === 'user')!)
  m.id = 'legacy-answer'
  m.text = '请撤回 ' + a
  delete m.caseInfo
  s.messages.push(m)
  s.intents.push({
    ...s.intents.at(-1)!,
    id: 'legacy-unknown',
    messageId: m.id,
    status: 'unknown',
    type: 'unknown',
  })
  const jobs = await projected()
  assert.deepEqual(jobs.find((j) => j.input.orderId === a)?.withdrawalChoice, {
    ...original,
    unrecognized: true,
    answer: { messageId: m.id, at: m.createdAt },
  })
  assert.equal(jobs.find((j) => j.input.orderId === b)?.withdrawalChoice, undefined)
  assert.ok(
    v
      .jobs()
      .every(
        (j) => (j.capabilityId !== capabilityId || j.status === 'waiting_approval') && !j.withdrawalChoice,
      ),
  )
  assert.equal(traffic.length, 0)
})
