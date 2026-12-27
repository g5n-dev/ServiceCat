import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, good, orderId } from './connectorFixture.ts'
import { planTurn } from '../server/intent.ts'
import type { Match } from '../knowledge.ts'

const refund = '退款 ' + orderId + '，需要手续费吗？'
const cancel = '取消订单 ' + orderId + '，需要手续费吗？'
const question = '北京门店' + refund

async function setup(t: TestContext) {
  const ctx = await fixture(t)
  const price = (title: string, amount: string) => title + '每笔' + amount + '元。'
  const put = (id: string, title: string, amount: string, scope = 'tenant') =>
    ctx.admin.call(
      '/knowledge/' + scope + '/documents/' + id,
      {
        title,
        content: price(title, amount),
        keywords: ['退款', '退货', '手续费', '北京门店'],
        publish: true,
      },
      200,
      'PUT',
    )
  async function ask(...inputs: string[]) {
    const v = await ctx.open()
    for (const text of inputs) await v.send(text)
    return v
  }
  type Visitor = Awaited<ReturnType<typeof ask>>
  async function check(v: Visitor, text: string, title: string, amount?: string) {
    const prior = v.session().messages.findLast((m) => m.role === 'user')!
    const count = v.jobs().length
    await v.send(text)
    const last = v.session().messages.at(-1)!
    const msg = v.session().messages.findLast((m) => m.role === 'user')!
    const intent = v.session().intents.findLast((i) => i.messageId === msg.id)
    const job = v.jobs().find((task) => task.intentId === intent?.id)
    assert.equal(v.jobs().length, count + 1, text)
    assert.equal(job?.capabilityId, 'knowledge.query', text)
    assert.equal(job?.status, 'completed', text)
    assert.equal(job?.intentId, intent?.id)
    assert.equal(msg.text, text)
    assert.equal(job?.input.text, title, text)
    assert.equal(job?.input.orderId, undefined)
    assert.deepEqual(intent?.feeFollowUp, { messageId: prior.id, query: title })
    if (amount) {
      assert.equal(last.text, price(title, amount), text)
      assert.deepEqual(last.source, { title, scope: 'tenant' })
      const [hit] = (await ctx.admin.call('/knowledge/search', { query: title })) as Match[]
      assert.equal((job!.result as { documentRevision: string }).documentRevision, hit.liveRevision)
    } else {
      assert.equal(last.source, undefined)
      assert.doesNotMatch(last.text, /元|扣款|已提交|撤回/)
    }
  }
  return { ...ctx, put, ask, check }
}

test('紧邻追问补齐门店、会员、渠道和商品，只替换同类条件，访客原话、检索任务和版本对应', async (t) => {
  const { put, ask, check, traffic } = await setup(t)
  await put('bj', '北京门店退款手续费', '五')
  await put('bj-vip', '北京门店会员退款手续费', '七')
  await put('sh', '上海门店退款手续费', '一')
  await put('sh-other', '上海门店非会员退款手续费', '二')
  await put('shop', '上海门店线上非会员退款手续费', '四')
  await put('ear', '上海门店线上耳机非会员退款手续费', '九')
  await put('wrong', '北京门店取消订单手续费', '六')
  const v = await ask(refund)
  await check(v, '北京门店的', '北京门店退款手续费', '五')
  await check(v, '那会员呢？', '北京门店会员退款手续费', '七')
  await check(v, '那上海门店呢？', '上海门店会员退款手续费')
  await check(v, '非会员呢？', '上海门店非会员退款手续费', '二')
  await check(v, '线上呢？', '上海门店线上非会员退款手续费', '四')
  await check(v, '耳机呢？', '上海门店线上耳机非会员退款手续费', '九')
  await check(await ask(cancel), '北京门店', '北京门店取消订单手续费', '六')
  await check(
    await ask('办理返款 ' + orderId + ' 手续费多少？'),
    '北京门店会员',
    '北京门店会员退款手续费',
    '七',
  )
  assert.equal(traffic.length, 0)
})

test('待审批退款不能被费用追问撤回、补单或重发，重启和知识改版后重新核价', async (t) => {
  const { env, ask, check, put, traffic, response, admin } = await setup(t)
  response.body = good
  const title = '北京门店退款手续费'
  await put('local', title, '五')
  const v = await ask('退款 ' + orderId, refund)
  const id = v.current().id
  await check(v, '北京门店的', title, '五')
  const history = JSON.stringify(v.session().messages.at(-1))
  await env.reopenWorkspace()
  await put('local', title, '七')
  await check(v, '北京门店呢？', title, '七')
  await put('remote', title, '八', 'platform')
  await check(v, '北京门店的呢？', title)
  await admin.call('/knowledge/platform/documents/remote/withdraw', {})
  await check(v, '北京门店', title, '七')
  assert.ok(v.session().messages.some((m) => JSON.stringify(m) === history))
  assert.deepEqual([v.current().id, v.current().status, traffic.length], [id, 'waiting_approval', 0])
  assert.equal((await v.approve()).status, 'completed')
  assert.equal(traffic.length, 1)
  assert.equal(traffic[0].body.orderId, orderId)
})

test('孤立、跨会话、换话题、混合条件和明确转人工都不能带回早前的价格', async (t) => {
  const { ask, put, traffic } = await setup(t)
  await put('local', '北京门店退款手续费', '五')
  await put('member', '北京门店会员退款手续费', '六')
  await ask(question)
  for (const inputs of [
    ['北京门店的'],
    ['那会员呢？'],
    [refund, '谢谢', '北京门店的'],
    [refund, '营业时间', '北京门店的'],
    [question, '查物流 ' + orderId, '那会员呢？'],
    [question, '那北京门店的营业时间呢？'],
    [question, '上海门店和北京门店呢？'],
    [question, '我不是金卡会员'],
    [question, '那会员呢？请转人工'],
    ['退款或取消订单手续费多少？', '北京门店的'],
    ['北京门店、上海门店退款手续费多少？', '那会员呢？'],
  ]) {
    const v = await ask(...inputs)
    assert.equal(v.session().intents.at(-1)?.feeFollowUp, undefined, inputs.join(' → '))
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /手续费每笔/)
  }
  assert.equal(traffic.length, 0)
})

test('退货、退款、仅退款、退货退款分别核价，冲突只作用于同种服务，追问也不得串用', async (t) => {
  const { put, ask, check, admin, traffic } = await setup(t)
  await put('only', '退货手续费', '六')
  assert.equal((await ask('退款手续费多少？')).session().messages.at(-1)!.source, undefined)
  for (const [name, amount] of [
    ['退款', '三'],
    ['仅退款', '一'],
    ['退货退款', '九'],
  ])
    await put('base-' + amount.codePointAt(0), name + '手续费', amount)
  for (const [name, amount] of [
    ['退款', '三'],
    ['仅退款', '一'],
    ['退货', '六'],
    ['退货退款', '九'],
  ]) {
    const v = await ask(name + '手续费多少？')
    assert.equal(v.session().messages.at(-1)!.text, name + '手续费每笔' + amount + '元。')
    await put('for-' + amount.codePointAt(0), '北京门店' + name + '手续费', amount)
    await check(v, '北京门店的', '北京门店' + name + '手续费', amount)
  }
  await put('extra', '退货手续费', '八', 'platform')
  const find = (query: string) => admin.call('/knowledge/search', { query, explain: true })
  assert.equal((await find('退货手续费')).feeIssue, 'conflict')
  assert.equal((await find('退款手续费')).hits[0].passage, '退款手续费每笔三元。')
  assert.equal(traffic.length, 0)
})

test('前文只能补充知识查询，不能绕过权限、过期上下文或 DSL 进入写流程', async (t) => {
  const { env, ask, put } = await setup(t)
  await put('bj', '北京门店退款手续费', '三')
  const v = await ask(refund)
  const state = structuredClone(env.store.state)
  const session = structuredClone(v.session())
  const next = () => planTurn(state, session.agentId, '北京门店的', session)
  assert.equal(next()[0].inputText, '北京门店退款手续费')
  const last = session.intents.at(-1)!
  last.contextClosed = true
  assert.ok(!next().some((p) => p.intent.feeFollowUp))
  delete last.contextClosed
  session.intents.push({ ...last, id: 'extra' })
  assert.ok(!next().some((p) => p.intent.feeFollowUp))
  session.intents.pop()
  state.agents[0].capabilityIds = state.agents[0].capabilityIds.filter((id) => id !== 'knowledge.query')
  assert.equal(next().flatMap((p) => p.calls).length, 0)
})

test('询价后带单号的追述、改口和会员否定不能生成写授权，明确新办仍受审批控制', async (t) => {
  const { ask, put, traffic } = await setup(t)
  await put('local', '北京门店退款手续费', '五')
  const b = 'SC20260519'
  for (const text of [
    '我只想问退款 ' + b,
    '我问的是办理返款 ' + b,
    '我问的是取消订单 ' + b,
    '我指的是' + b + '的退款',
    '只想问，北京门店的退款 ' + b,
    '我是说北京门店的退款，订单' + b,
    '我问的是修改收货地址 ' + b + ' 为合成市示例路九号',
    '北京门店的，没说退款 ' + b,
    '不是退款，退货',
  ]) {
    const v = await ask(refund, text, b)
    assert.ok(
      v.jobs().every((j) => ['knowledge.query', 'order.query'].includes(j.capabilityId)),
      text,
    )
    assert.ok(
      v.session().intents.every((i) => i.status !== 'waiting_approval'),
      text,
    )
  }
  for (const text of ['我不是VIP会员', '不是VIP会员']) {
    const v = await ask('退款 ' + orderId, refund, text)
    assert.equal(v.current().status, 'waiting_approval')
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已撤回|元/)
  }
  const fresh = await ask(question, '请办理退款 ' + b)
  assert.equal(fresh.current().input.orderId, b)
  assert.equal(fresh.current().status, 'waiting_approval')
  assert.equal(traffic.length, 0)
})

test('英文 return fee 和 refund fee 各自匹配，普通检索不得从门店或营业时间套入费用', async (t) => {
  const { admin, ask } = await setup(t)
  const title = '北京门店 return fee'
  await admin.call(
    '/knowledge/tenant/documents/english',
    { title, content: title + ' is $9.', keywords: ['北京门店', '手续费'], publish: true },
    200,
    'PUT',
  )
  for (const [text, expected] of [
    ['北京门店的', false],
    ['北京门店营业时间？', false],
    ['北京门店退款手续费多少？', false],
    ['北京门店退货手续费多少？', true],
    ['北京门店 return fee?', true],
  ] as const) {
    const v = await ask(text)
    assert.equal(v.session().messages.at(-1)!.source?.title, expected ? title : undefined, text)
    assert.equal((await admin.call('/knowledge/search', { query: text })).length, Number(expected))
  }
})

test('单独咨询、结束后重问或连续澄清都不能获得写入授权', async (t) => {
  const { ask, traffic } = await setup(t)
  const id = 'SC20260519'
  for (const words of [
    [refund, '请问如何申请退款？', '我只是问退款 ' + id],
    ['我只是问取消订单 ' + id],
    ['我就问退款 ' + id],
    ['我只是在问退款 ' + id],
    ['我只是咨询取消订单 ' + id],
    ['I am only asking about refund ' + id],
    [refund, '谢谢', '我只想问退款 ' + id],
    [refund, '我问的是退款', '我问的是取消订单 ' + id],
    [refund, '我问的是取消订单', '没有授权退款 ' + id],
  ]) {
    const v = await ask(...words, id)
    assert.ok(
      v.jobs().every((j) => ['knowledge.query', 'order.query'].includes(j.capabilityId)),
      words.join(' → '),
    )
    assert.ok(v.session().intents.every((i) => i.status !== 'waiting_approval'))
  }
  assert.equal(traffic.length, 0)
})
