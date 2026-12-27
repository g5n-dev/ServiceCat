import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, capabilityId as cap, orderId as a, other as b, good } from './connectorFixture.ts'
import { orderAttempts } from '../receiptHistory.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'

const askA = '北京门店退款 ' + a + ' 手续费多少？'
const askB = '上海门店退款 ' + b + ' 手续费多少？'
const acceptA = '我同意手续费，申请退款 ' + a
const acceptB = '费用已确认，请退款 ' + b
const pair = acceptA + '；' + acceptB

async function setup(t: TestContext) {
  const f = await fixture(t)
  const publish = async (place: string, price: string) => {
    const title = place + '门店退款手续费'
    await f.admin.call(
      '/knowledge/tenant/documents/' + (place === '北京' ? 'a' : 'b'),
      {
        title,
        content: title + '每笔' + price + '元。',
        keywords: ['退款', '手续费'],
        publish: true,
      },
      200,
      'PUT',
    )
  }
  await publish('北京', '五')
  await publish('上海', '四')
  async function start() {
    const v = await f.open()
    await v.send(askA)
    assert.match(v.session().messages.at(-1)!.text, /五元/)
    await v.send(askB)
    assert.match(v.session().messages.at(-1)!.text, /四元/)
    const writes = () => v.jobs().filter((j) => j.capabilityId === cap)
    const task = (order: string) => writes().find((j) => j.input.orderId === order)!
    const approve = async (order: string) => {
      f.response.body = { ...good, orderId: order }
      await f.admin.call('/tasks/' + task(order).id + '/approve', {})
      for (let i = 0; i < 300 && ['queued', 'running', 'verifying'].includes(task(order).status); i++)
        await delay(10)
      return task(order)
    }
    return { ...v, writes, task, approve }
  }
  return { ...f, start, publish }
}

test('两份独立确认各自绑定报价、任务、回执和连接器输入，倒序批准，重开后不重复派发', async (t) => {
  const { start, env, traffic } = await setup(t)
  const v = await start()
  await v.send(pair)
  assert.deepEqual(
    orderAttempts(v.session(), v.jobs(), {})?.map((r) => r.task.input.text),
    [acceptA, acceptB],
  )
  for (const order of [a, b]) {
    const task = v.task(order)
    assert.equal(task.status, 'waiting_approval')
    const i = v.session().intents.find((i) => i.id === task.intentId)!
    const question = v.session().messages.find((m) => m.id === i.feeQuote?.messageId)
    assert.equal(question?.text, order === a ? askA : askB)
  }
  const n = v.session().intents.length
  await env.reopenWorkspace()
  await v.send(pair)
  assert.equal(v.session().intents.length, n)
  assert.equal(v.writes().length, 2)
  assert.equal((await v.approve(b)).status, 'completed')
  assert.equal((await v.approve(a)).status, 'completed')
  assert.deepEqual(
    traffic.map((t) => t.body),
    [
      { orderId: b, intent: 'order.refund', text: acceptB },
      { orderId: a, intent: 'order.refund', text: acceptA },
    ],
  )
  assert.notEqual(traffic[0].key, traffic[1].key)
})

test('报价变动后只阻止变价单，另一单的待审、分支和历史评测仍独立', async (t) => {
  const { start, admin, publish, env, traffic } = await setup(t)
  const v = await start()
  await v.send(pair)
  const m = v.session().messages.find((m) => m.text === pair)!
  await publish('北京', '十五')
  const quote = (order: string) => admin.call('/tasks/' + v.task(order).id + '/fee-quote')
  assert.equal((await quote(a)).valid, false)
  assert.equal((await quote(b)).valid, true)
  const branch = await admin.call('/evaluations/branch', {
    sessionId: v.id,
    messageId: m.id,
    inputs: [pair],
    sandbox: { tools: {} },
  })
  assert.deepEqual(branch.original, branch.branch[0])
  assert.equal(branch.original.jobs.length, 1)
  const noSearch = prepareEvaluations(env.store.state)({
    id: 'no-search',
    origin: { kind: 'turn', sessionId: v.id, messageId: m.id },
    agentId: 'mia',
    text: pair,
    expected: 'order.refund',
  }).plan()
  assert.deepEqual(
    noSearch.flatMap((p) => p.calls),
    [],
  )
  assert.equal((await v.approve(a)).status, 'failed')
  assert.equal(v.task(a).attempts, 0)
  assert.equal((await v.approve(b)).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [b],
  )
})

test('重写历史子句、错指订单或调换任务输入不能继续使用旧确认', async (t) => {
  const { start, env, traffic } = await setup(t)
  for (const change of ['source', 'input', 'ref']) {
    const v = await start()
    await v.send(pair)
    const order = v.task(a)
    assert.ok(order)
    const origin = v.session().intents.find((i) => i.id === order.intentId)!
    if (change === 'source')
      v.session().messages.find((m) => m.text === pair)!.text = acceptA + '；不要退款 ' + b
    if (change === 'input') order.input.text = acceptB
    if (change === 'ref')
      origin.feeQuote = v.session().intents.find((i) => i.id === v.task(b).intentId)!.feeQuote
    await env.reopenWorkspace()
    assert.equal((await v.approve(a)).status, 'failed')
    assert.equal(v.task(a).attempts, 0)
  }
  assert.equal(traffic.length, 0)
})

test('单句止办乙、办理甲，另一次独立读乙，接收端均只见甲的明确指令', async (t) => {
  const { start, traffic } = await setup(t)
  const v = await start()
  await v.send(acceptB)
  await v.send(acceptA + '；退款 ' + b + ' 先别办')
  assert.equal(v.task(b).status, 'cancelled')
  assert.equal((await v.approve(a)).status, 'completed')
  const fresh = await start()
  await fresh.send('查物流 ' + b + '。' + acceptA)
  assert.equal(fresh.jobs().find((j) => j.capabilityId === 'logistics.query')?.input.orderId, b)
  assert.equal((await fresh.approve(a)).status, 'completed')
  assert.deepEqual(
    traffic.map((t) => t.body.text),
    [acceptA, acceptA],
  )
})

test('取消对指定订单的扣费授权只撤该笔，不创建撤单，含两条待审的反问不操作', async (t) => {
  const { start, traffic } = await setup(t)
  for (const stop of [
    '取消对 ' + b + ' 的费用授权',
    '我只撤回 ' + b + ' 的手续费授权',
    '我撤销 ' + b + ' 刚才的报价确认',
    '我不再授权扣 ' + b + ' 的手续费',
  ]) {
    const v = await start()
    await v.send(acceptA)
    await v.send(acceptB)
    for (const ask of [
      '我撤销之前的费用确认',
      '怎么取消对 ' + b + ' 的费用授权？',
      '我没有撤回对手续费的同意',
    ]) {
      await v.send(ask)
      assert.ok(v.writes().every((t) => t.status === 'waiting_approval'))
    }
    await v.send(stop)
    assert.equal(v.task(b).status, 'cancelled', stop)
    assert.equal(v.task(a).status, 'waiting_approval')
    assert.equal(v.jobs().length, 4)
    assert.equal((await v.approve(a)).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((t) => t.body.orderId),
    [a, a, a, a],
  )
})

test('确认缺少单号后即使补号也不能把旧报价当成授权，明确重提恢复', async (t) => {
  const { start, publish, traffic } = await setup(t)
  const v = await start()
  await v.send('我接受刚才的报价，申请退款')
  assert.match(v.session().messages.at(-1)!.text, /完整订单号/)
  await publish('北京', '十五')
  await v.send(a)
  assert.equal(v.writes().length, 0)
  await v.send(askA)
  await v.send('我认可你刚才给的报价，帮我退款 ' + a)
  assert.equal((await v.approve(a)).status, 'completed')
  assert.equal(traffic.length, 1)
})

test('不同措辞引用报价仍核对历史价格，明确金额、错门店、跨单改口需要重新说明', async (t) => {
  const { start, publish, traffic } = await setup(t)
  const v = await start()
  await publish('北京', '十五')
  for (const w of [
    '按刚才的报价，帮我退款 ',
    '我同意之前的报价，申请退款 ',
    '请按上海门店价格申请退款 ',
    '我同意四元手续费，请退款 ',
    '刚才的报价没问题，请退款 ',
  ]) {
    await v.send(w + a)
    assert.equal(v.writes().length, 0, w)
  }
  await v.send(acceptA + '，不对，改成退款 ' + b)
  assert.equal(v.writes().length, 0)
  assert.equal(traffic.length, 0)
})

test('混合询价和独立读取不得遗漏已展示的报价，也不能当成精确授权', async (t) => {
  const { open, publish, traffic } = await setup(t)
  const v = await open()
  await v.send('查订单 ' + b + '，' + askA)
  assert.match(v.session().messages.at(-1)!.text, /五元/)
  await publish('北京', '十五')
  await v.send(acceptA)
  assert.equal(v.current(), undefined)
  assert.match(v.session().messages.at(-1)!.text, /重新查询/)
  assert.equal(traffic.length, 0)
})

test('普通双写、共享一次确认、少一份报价或第三个请求均不能拆作独立审批', async (t) => {
  const { open, start } = await setup(t)
  const single = await open()
  await single.send(askA)
  await single.send(pair)
  assert.equal(single.current(), undefined)
  for (const input of [
    acceptA + ' 和 ' + b,
    acceptA + '；申请退款 ' + b,
    acceptA + '，' + acceptB,
    pair + '；取消订单 ' + b,
    '申请退款 ' + a + '；请退款 ' + b,
  ]) {
    const v = await start()
    await v.send(input)
    assert.deepEqual(
      v.jobs().filter((j) => j.capabilityId !== 'knowledge.query'),
      [],
      input,
    )
  }
})

test('客户自行明确接受费用后可撤回该授权，普通订单申请保持不变', async (t) => {
  const { open, traffic } = await setup(t)
  const v = await open()
  await v.send('申请退款 ' + a)
  await v.send(acceptB)
  await v.send('取消 ' + b + ' 的手续费授权')
  assert.deepEqual(
    v.jobs().map((j) => [j.input.orderId, j.status]),
    [
      [b, 'cancelled'],
      [a, 'waiting_approval'],
    ],
  )
  assert.equal(traffic.length, 0)
})

test('取消订单的费用授权不等于取消订单，反问、否定和执行前的旧批准也不改动订单', async (t) => {
  const { start, traffic, admin } = await setup(t)
  for (const text of [
    '取消订单 ' + a + ' 的费用授权',
    '我想取消订单 ' + a + ' 的手续费授权',
    '取消订单 ' + a + ' 的扣费授权，别取消订单本身',
    '取消 ' + a + ' 的扣款授权',
    '撤回订单 ' + a + ' 的手续费授权',
    '取消订单 ' + a + ' 的退款手续费授权',
  ]) {
    const v = await start()
    await v.send(acceptA)
    for (const prefix of ['请不要', '怎么']) {
      await v.send(prefix + text)
      assert.equal(v.task(a).status, 'waiting_approval')
      assert.equal(v.jobs().length, 3)
    }
    const id = v.task(a).id
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId !== 'knowledge.query')
        .map((j) => [j.id, j.status, j.attempts]),
      [[id, 'cancelled', 0]],
      text,
    )
    await admin.call('/tasks/' + id + '/approve', {}, 400)
  }
  assert.equal(traffic.length, 0)
})

test('取消订单属于第一份独立报价，不能与第二单的费用确认拼成撤回授权', async (t) => {
  const { admin, open, traffic } = await setup(t)
  await admin.call(
    '/knowledge/tenant/documents/cancel',
    {
      title: '北京门店取消订单手续费',
      content: '北京门店取消订单手续费每笔六元。',
      keywords: ['北京门店', '取消订单', '手续费'],
      publish: true,
    },
    200,
    'PUT',
  )
  const v = await open()
  await v.send('北京门店取消订单 ' + a + ' 手续费多少？')
  assert.match(v.session().messages.at(-1)!.text, /六元/)
  await v.send(askB)
  await v.send('我接受刚才的报价，请取消订单 ' + a + '；' + acceptB)
  const writes = v.jobs().filter((j) => j.status === 'waiting_approval')
  assert.deepEqual(
    writes.map((j) => [j.input.orderId, j.capabilityId]),
    [
      [b, cap],
      [a, 'order.cancel'],
    ],
  )
  for (const job of writes) assert.equal((await admin.call('/tasks/' + job.id + '/fee-quote')).valid, true)
  assert.equal(traffic.length, 0)
})
