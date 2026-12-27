import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Flow, Task } from '../shared.ts'
import { capabilityId, fixture, good, orderId as a, other as b } from './connectorFixture.ts'

const stop = '撤回订单 ' + a + ' 的退款申请'
const revoke = '撤回订单 ' + a + ' 的手续费授权'
const grant = '费用已确认，请退款 ' + a
const keep = '不要撤回订单 ' + b + ' 的退款申请'

async function start(t: TestContext, chain = false) {
  const f = await fixture(t)
  if (chain) {
    const flow: Flow = {
      id: 'refund-abort',
      name: '退款与结果跟进',
      enabled: true,
      nodes: [
        { id: 'request', type: 'trigger', value: 'order.refund', label: '退款', x: 0, y: 0 },
        { id: 'write', type: 'capability', value: capabilityId, label: '提交', x: 200, y: 0 },
        { id: 'track', type: 'capability', value: 'order.query', label: '后查', x: 400, y: 0 },
        { id: 'next', type: 'handoff', value: '后续转接', label: '转接', x: 600, y: 0 },
      ],
      edges: [
        { id: 'one', source: 'request', target: 'write' },
        { id: 'two', source: 'write', target: 'track' },
        { id: 'three', source: 'track', target: 'next' },
      ],
    }
    await f.admin.call('/flows', flow)
    await f.admin.call('/agents', { ...f.env.store.state.agents[0], flowId: flow.id })
  }
  const v = await f.open()
  const link = () => {
    const m = v.session().messages.findLast((m) => m.role === 'user')!
    return { messageId: m.id, at: m.createdAt }
  }
  return { ...f, ...v, link }
}

test('撤回澄清只接受仍然有效的命令，问句、否定或改口后补号均不能撤回', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const words of [
    ['上一笔退款申请是否撤回？', a],
    ['我没叫你撤回上一笔退款申请', a],
    ['我决定不撤回上一笔退款申请', a],
    ['请别把上一笔退款申请撤回', a],
    ['订单 ' + a + ' 上一笔退款申请是否撤回？'],
    ['撤回上一笔退款申请', '我没让你撤回', a],
    ['请撤销上一笔退款申请', '先不要撤回了', a],
    ['撤回上一笔退款', '我只是想问问', a],
    ['撤回上一笔退款申请', '撤销要手续费吗？', a],
  ]) {
    const v = await open()
    await v.send()
    await v.send('申请退款 ' + b)
    for (const text of words) await v.send(text)
    const jobs = v.jobs().filter((j) => j.capabilityId === capabilityId)
    assert.equal(jobs.length, 2, words.join(' / '))
    assert.ok(
      jobs.every((j) => j.status === 'waiting_approval' && !j.withdrawalRequest),
      words.join(' / '),
    )
  }
  assert.equal(traffic.length, 0)
})

test('明确撤回上一笔后补号，撤回原话指向补号轮，保留另一单并隔离受限视图', async (t) => {
  const v = await start(t)
  await v.send()
  const original = v.current().id
  await v.send('退款 ' + b)
  await v.send('撤回上一笔退款申请')
  await v.send(a)
  const link = v.link()
  await v.env.reopenWorkspace()
  const task = v.jobs().find((j) => j.id === original)!
  assert.equal(task.status, 'cancelled')
  assert.deepEqual(task.withdrawalRequest, link)
  const other = v.jobs().find((j) => j.input.orderId === b)!
  assert.equal(other.status, 'waiting_approval')
  assert.equal(other.withdrawalRequest, undefined)
  for (const reader of [v.admin, await v.env.account('operator')]) {
    const tasks: Task[] = (await reader.call('/state')).tasks
    assert.deepEqual(tasks.find((j) => j.id === original)?.withdrawalRequest, link)
  }
  for (const reader of [v.guest, await v.env.account('agent')])
    assert.doesNotMatch(JSON.stringify(await reader.call('/state')), /withdrawalRequest/)
  assert.equal(v.traffic.length, 0)
})

for (const code of [200, 400, 429, 202]) {
  test('外部已收到退款后申请撤回，保留真实回执、禁止补投和派生后查 HTTP ' + code, async (t) => {
    const v = await start(t, true)
    let release!: () => void
    v.response.wait = new Promise<void>((resolve) => (release = resolve))
    v.response.code = code
    v.response.body = good
    await v.send()
    const pending = v.approve()
    try {
      for (let n = 0; n < 200 && !v.traffic.length; n++) await delay(10)
      assert.equal(v.traffic.length, 1)
      assert.equal(v.current().status, 'running')
      await v.send(stop)
      assert.match(v.session().messages.at(-1)!.text, /无法确认是否撤回/)
      assert.equal(v.current().status, 'running')
      assert.deepEqual(v.current().withdrawalRequest, v.link())
    } finally {
      release()
      await pending
    }
    const link = v.link()
    const expected = code === 200 ? 'completed' : code === 202 ? 'uncertain' : 'failed'
    assert.equal(v.current().status, expected)
    await v.env.reopenWorkspace()
    const job = v.current()
    assert.deepEqual(job.withdrawalRequest, link)
    assert.equal(job.status, expected)
    assert.equal(job.attempts, 1)
    await v.admin.call(v.path() + '/retry', {}, 400)
    assert.equal(v.jobs().length, 2)
    const after = v.jobs().find((j) => j.dependsOn === job.id)!
    assert.deepEqual([after.status, after.attempts, after.withdrawalRequest], ['cancelled', 0, undefined])
    assert.equal(v.session().status, 'active')
    assert.equal(v.traffic.length, 1)
    assert.equal(
      v.env.store.state.events.filter(
        (e) =>
          e.type === 'execution.cancellation_unavailable' &&
          e.taskId === job.id &&
          e.data.messageId === link.messageId,
      ).length,
      1,
    )
    assert.ok(!v.env.store.state.events.some((e) => e.type === 'execution.retrying' && e.taskId === job.id))
  })
}

for (const [text, paid] of [
  [stop, false],
  [revoke, true],
  [stop + '，' + keep, true],
] as const)
  test('待核实收到新撤回后旧决定失效，重启后按原操作核实一次 · ' + text, async (t) => {
    const v = await start(t)
    await v.send(paid ? grant : '退款 ' + a)
    assert.equal((await v.approve()).status, 'uncertain')
    const first = v.review()
    const now = Date.now
    try {
      Date.now = () => first.updatedAt
      await v.send(text)
    } finally {
      Date.now = now
    }
    const link = v.link()
    assert.deepEqual(v.current().withdrawalRequest, link)
    assert.equal(v.current().status, 'uncertain')
    assert.ok(v.current().updatedAt > first.updatedAt)
    assert.match(v.session().messages.at(-1)!.text, /结果尚未确认/)
    const second = v.review()
    await v.env.reopenWorkspace()
    assert.deepEqual(v.current().withdrawalRequest, link)
    const path = v.path() + '/reconcile'
    await v.admin.call(path, first, 409)
    await v.send('不要撤回我的退款申请 ' + a)
    await v.send('撤回退款申请 ' + b)
    await v.send('上一笔退款申请是否撤回？')
    assert.deepEqual(v.current().withdrawalRequest, link)
    assert.equal(v.current().updatedAt, second.updatedAt)
    await v.admin.call(path, second)
    assert.equal(v.current().status, 'completed')
    await v.admin.call(path, second, 409)
    assert.equal(v.traffic.length, 1)
  })

test('写入撤回凭证失败不能留下错误的复核版本或审计事件', async (t) => {
  const v = await start(t)
  await v.send()
  await v.approve()
  const old = structuredClone(v.current())
  const db = new DatabaseSync(join(v.env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER prevent_notice BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.cancellation_unavailable' BEGIN SELECT RAISE(ABORT,'test_abort'); END",
    )
    await v.guest.request('/sessions/' + v.id + '/messages', { text: stop })
  } finally {
    db.exec('DROP TRIGGER IF EXISTS prevent_notice')
    db.close()
  }
  assert.deepEqual(v.current(), old)
  assert.equal(
    v.env.store.state.events.filter((e) => e.type === 'execution.cancellation_unavailable').length,
    0,
  )
  await v.env.reopenWorkspace()
  assert.equal(v.current().updatedAt, old.updatedAt)
  await v.send(stop)
  assert.deepEqual(v.current().withdrawalRequest, v.link())
  assert.equal(v.traffic.length, 1)
})

test('仅有异单退款或未持有同单另一授权时，不能借保留对象的单号撤销另一笔', async (t) => {
  const v = await start(t)
  const text = '保留订单 ' + a + ' 取消订单的手续费授权，只撤回退款的手续费授权'
  await v.send('费用已确认，请退款 ' + b)
  const other = v.current()
  await v.send(text)
  assert.equal(other.status, 'waiting_approval')
  await v.send('费用已确认，请取消订单 ' + a)
  await v.send(text)
  assert.equal(other.status, 'waiting_approval')
  assert.equal(v.jobs().length, 2)
  const same = await v.open()
  await same.send(grant)
  await same.send(text)
  assert.equal(same.current().status, 'waiting_approval')
  await same.send('费用已确认，请取消订单 ' + a)
  await same.send(text)
  assert.equal(same.current().status, 'cancelled')
  assert.equal(v.traffic.length, 0)
})

const scoped = '保留订单 ' + a + ' 取消订单的手续费授权，只撤回退款的手续费授权'
for (const situation of [
  'only',
  'both',
  'closedBefore',
  'closedAfter',
  'otherOpen',
  'otherClosed',
  'unpricedPeer',
]) {
  test('旧任务缺少撤回对象单号时，按发言当时的同单保留操作及跨单候选复核 · ' + situation, async (t) => {
    const v = await start(t)
    await v.send(grant)
    const id = v.current().id
    const path = '/tasks/' + id
    if (situation !== 'only') await v.send('费用已确认，请取消订单 ' + a)
    const cancel = v.jobs().find((j) => j.capabilityId === 'order.cancel')
    if (situation === 'closedBefore') await v.admin.call('/tasks/' + cancel!.id + '/cancel', {})
    if (situation.startsWith('other') || situation === 'unpricedPeer') {
      await v.send(situation === 'unpricedPeer' ? '申请退款 ' + b : '费用已确认，请退款 ' + b)
      const second = v.jobs().find((j) => j.input.orderId === b)!
      if (situation === 'otherClosed') await v.admin.call('/tasks/' + second.id + '/cancel', {})
    }
    // Reconstruct the original utterance of a legacy recognizer that
    // handled the turn as small talk and left the approvals open.
    await v.send('营业时间')
    const m = v.session().messages.findLast((m) => m.role === 'user')!
    m.text = scoped
    assert.equal(m.caseInfo?.feeClarification, undefined)
    if (situation === 'closedAfter') await v.admin.call('/tasks/' + cancel!.id + '/cancel', {})
    v.env.store.save(true)
    await v.env.reopenWorkspace()
    const blocked = ['both', 'closedAfter', 'otherClosed', 'unpricedPeer'].includes(situation)
    const tasks: Task[] = (await v.admin.call('/state')).tasks
    assert.deepEqual(
      tasks.filter((j) => j.feeAuthorizationWithdrawn).map((j) => j.id),
      blocked ? [id] : [],
    )
    const job = () => v.jobs().find((j) => j.id === id)!
    v.response.body = good
    await v.admin.call(path + '/approve', {})
    for (let n = 0; n < 200 && ['queued', 'running', 'verifying'].includes(job().status); n++) await delay(10)
    assert.equal(job().status, blocked ? 'failed' : 'completed')
    assert.equal(job().attempts, blocked ? 0 : 1)
    assert.equal(v.traffic.length, blocked ? 0 : 1)
  })
}

test('旧的别名撤回和跨单保留只作用于原规则及订单，不能阻断相同操作的另一项服务', async (t) => {
  const f = await fixture(t)
  for (const alias of [false, true]) {
    const v = await f.open()
    await v.send((alias ? '办理返款 ' : '退款 ') + a)
    await v.send('营业时间')
    v.session().messages.findLast((m) => m.role === 'user')!.text =
      '撤回办理返款 ' + a + '；不要撤回退款申请 ' + b
    f.env.store.save(true)
    await f.env.reopenWorkspace()
    const tasks: Task[] = (await f.admin.call('/state')).tasks
    assert.equal(
      tasks.find((j) => j.id === v.current().id)?.refundApplicationWithdrawn,
      alias ? true : undefined,
    )
    f.response.body = good
    if (alias) {
      await f.admin.call(v.path() + '/approve', {}, 409)
      assert.equal(v.current().status, 'waiting_approval')
      assert.equal(v.current().attempts, 0)
    } else assert.equal((await v.approve()).status, 'completed')
    assert.equal(v.current().attempts, alias ? 0 : 1)
  }
  assert.equal(f.traffic.length, 1)
})

test('紧邻同单报价的“先不问了”不能当作接受，异单、营业时间插问和明确确认分别判断', async (t) => {
  const f = await fixture(t)
  await f.admin.call(
    '/knowledge/tenant/documents/skip',
    {
      title: '北京门店退款手续费',
      content: '北京门店退款手续费每笔五元。',
      keywords: ['退款', '手续费'],
      publish: true,
    },
    200,
    'PUT',
  )
  for (const kind of ['same', 'different', 'hours', 'legacy']) {
    const v = await f.open()
    await v.send(kind === 'hours' ? '营业时间' : '北京门店退款 ' + a + ' 手续费多少？')
    if (kind !== 'hours') assert.match(v.session().messages.at(-1)!.text, /五元/)
    const input = '先不问了，申请退款 ' + (kind === 'different' ? b : a)
    if (kind === 'legacy') {
      await v.send('申请退款 ' + a)
      const old = v.session().messages.findLast((m) => m.role === 'user')!
      old.text = input
      v.current().input.text = input
      f.env.store.save(true)
      await f.env.reopenWorkspace()
      const task = await v.approve()
      assert.equal(task.status, 'failed')
      assert.equal(task.attempts, 0)
      assert.match(v.session().messages.at(-1)!.text, /未明确接受费用/)
      continue
    }
    await v.send(input)
    if (kind === 'same') {
      assert.match(v.session().messages.at(-1)!.text, /明确确认费用/)
      assert.equal(v.jobs().filter((j) => j.capabilityId === capabilityId).length, 0)
      await v.send(grant)
    }
    assert.equal(v.current()?.status, 'waiting_approval', kind)
  }
  assert.equal(f.traffic.length, 0)
})
