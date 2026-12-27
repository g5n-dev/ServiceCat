import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capabilityId, fixture, good, orderId as a, other as b } from './connectorFixture.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { simulate } from '../server/explorationChecks.ts'
import { planTurn } from '../server/intent.ts'

test('口语否认、未决定和拒绝收费不能授权新业务，预览、评测、分支与真实任务一致', async (t) => {
  const { env, admin, open, traffic } = await fixture(t)
  for (const text of [
    '我没答应退款 ' + b,
    '我不赞成办理返款 ' + b,
    '退款 ' + b + '，我拒绝了',
    '我 没 点 头 取 消 订 单 ' + b,
    '退款 ' + b + ' 不是我申请的',
    '退款 ' + b + '，我还在考虑',
    '我没委托你修改收货地址 ' + b + ' 为上海市测试路三号',
    '我不接受手续费，退款 ' + b,
    '我没答复要退款 ' + b,
    'I never approved a refund for ' + b,
    'I refuse a refund for ' + b,
    '先问我，再退款 ' + b,
  ]) {
    const v = await open()
    await v.send('退款 ' + a + '，手续费多少？')
    assert.deepEqual(
      planTurn(env.store.state, 'mia', text).flatMap((p) => p.calls),
      [],
      text,
    )
    await v.send(text)
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    const plan = prepareEvaluations(env.store.state)({
      id: 'deny',
      agentId: 'mia',
      text,
      expected: 'unknown',
      origin: { kind: 'turn', sessionId: v.id, messageId: anchor.id },
    }).plan()
    assert.deepEqual(
      plan.flatMap((p) => p.calls),
      [],
      text,
    )
    const branch = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: anchor.id,
      inputs: [text, b],
      sandbox: { tools: {} },
    })
    assert.deepEqual(branch.original, branch.branch[0])
    for (const turn of branch.branch)
      assert.ok(
        turn.jobs.every((j: { capabilityId: string }) => j.capabilityId === 'order.query'),
        text,
      )
    await v.send(b)
    assert.ok(
      v.jobs().every((j) => ['knowledge.query', 'order.query'].includes(j.capabilityId)),
      text,
    )
  }
  assert.equal(traffic.length, 0)
})

test('拒绝的作用对象与独立查单分开，单号在查询词之前也不能借用，持久化后仅批准保留单', async (t) => {
  const { open, env, traffic } = await fixture(t)
  for (const [request, read] of [
    ['查一下 ' + b + ' 的物流', 'logistics.query'],
    ['我想查' + b + '的物流', 'logistics.query'],
    ['再看下' + b + '的订单', 'order.query'],
    ['订单 ' + b + ' 到哪了？', 'logistics.query'],
  ]) {
    const v = await open()
    await v.send('申请退款 ' + a)
    const rejected = v.current().id
    await v.send('申请退款 ' + b)
    const kept = v.current().id
    await v.send('退款 ' + a + ' 需要手续费吗？')
    await v.send('我没同意退款，' + request)
    const jobs = () => v.jobs().filter((j) => j.capabilityId === capabilityId)
    assert.deepEqual(
      jobs().map((j) => j.status),
      ['waiting_approval', 'waiting_approval'],
      request,
    )
    const lookup = v.jobs().find((j) => j.capabilityId === read)!
    assert.equal(lookup.input.orderId, b)
    assert.doesNotMatch(String(lookup.input.text), /退款|同意/)
    await v.send('我没答应退款 ' + a + '，' + request)
    await env.reopenWorkspace()
    assert.equal(jobs().find((j) => j.id === rejected)?.status, 'cancelled')
    assert.equal(jobs().find((j) => j.id === kept)?.status, 'waiting_approval')
    await env.admin.call('/tasks/' + rejected + '/approve', {}, 400)
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [b, b, b, b],
  )
})

test('询问商家审批决定只查原申请，不能把被拒绝当成客户要求撤回', async (t) => {
  const { open, env, traffic, response } = await fixture(t)
  response.body = good
  const v = await open()
  await v.send('申请退款 ' + a)
  const id = v.current().id
  for (const question of [
    '退款 ' + a + ' 为什么被拒绝了？',
    '商家拒绝退款 ' + a + ' 怎么办？',
    '你们不同意退款 ' + a + ' 吗？',
    '退款 ' + a + ' 还没批准，多久能好？',
    'Why was my refund ' + a + ' not approved?',
  ]) {
    await v.send(question)
    assert.equal(v.session().intents.at(-1)?.inquiryFor, 'order.refund', question)
    assert.match(v.session().messages.at(-1)!.text, /人工审批|等待审批/, question)
    assert.equal(v.current().status, 'waiting_approval', question)
  }
  await env.reopenWorkspace()
  assert.equal(v.current().id, id)
  assert.equal(traffic.length, 0)
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [a],
  )
})

test('双否定、拒绝其他对象和无边界的混合句只澄清，收到本人明确拒绝才撤回', async (t) => {
  const { open, traffic } = await fixture(t)
  const v = await open()
  await v.send('申请退款 ' + a)
  const id = v.current().id
  for (const text of [
    '我没说不要退款 ' + a,
    '我没同意扣手续费，退款 ' + a,
    '退款 ' + a + '，我拒绝的是优惠券',
    '我并非不同意退款 ' + a,
    '我没同意退款 查一下' + a + '的物流',
    '不要撤回退款 ' + a,
    '我没有拒绝退款 ' + a,
  ]) {
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId === capabilityId)
        .map((j) => [j.id, j.status]),
      [[id, 'waiting_approval']],
      text,
    )
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已撤回|已退款/, text)
  }
  await v.send('退款 ' + a + '，我不接受')
  assert.equal(v.current().status, 'cancelled')
  assert.equal(traffic.length, 0)
})

test('语音中独立拒绝结束补单，新报完整指令仍能重新送审', async (t) => {
  const { open, env, traffic } = await fixture(t)
  for (const word of ['我没让你', '我不打算申请了', '我没答应', '我没说要办', '我 没 同 意', '我拒绝']) {
    const v = await open()
    v.session().channel = 'voice'
    await v.send('申请退款')
    await v.send(word)
    await env.reopenWorkspace()
    await v.send(b)
    assert.ok(!v.current(), word)
    const u = await open()
    u.session().channel = 'voice'
    await u.send(word)
    await u.send('退款 ' + b)
    assert.ok(!u.current(), word)
    await u.send('我现在确认申请退款 ' + b)
    assert.equal(u.current().status, 'waiting_approval')
    assert.equal((await u.approve()).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    Array(6).fill(b),
  )
})

test('旧版审批不能只按截取后的肯定短语通过，预演和重启审批均拦截', async (t) => {
  const { open, env, traffic } = await fixture(t)
  for (const input of [
    '我没答应退款 ' + b,
    '我不赞成退款 ' + b,
    '退款 ' + b + '，我还在考虑',
    '我没点头退款 ' + b,
  ]) {
    const v = await open()
    await v.send('退款 ' + b)
    const id = v.current().id
    v.session().messages.find((m) => m.role === 'user')!.text = input
    await env.reopenWorkspace()
    const job = env.store.state.tasks.find((j) => j.id === id)!
    assert.ok(
      simulate(env.store.state, job).checks.some((c) => c.status === 'blocked'),
      input,
    )
    const done = await v.approve()
    assert.deepEqual([done.status, done.attempts], ['failed', 0], input)
  }
  assert.equal(traffic.length, 0)
})

test('先陈述此前态度再明确新办必须有完整新指令，按原审批投递一次', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const phrase of [
    '刚才没同意，现在确认申请退款 ',
    '我没有拒绝，麻烦提交退款 ',
    '我不是问费用，直接给我退款 ',
    '之前只是咨询。现在正式申请退款 ',
  ]) {
    const v = await open()
    await v.send(phrase + b)
    assert.equal(v.current().input.orderId, b)
    assert.equal(v.current().status, 'waiting_approval')
    assert.equal((await v.approve()).status, 'completed')
  }
  for (const text of [
    '我刚才没同意，现在确认申请退款',
    '我刚才没同意，现在确认申请退款 ' + b + ' 如果没发货',
    '我刚才没同意，现在确认申请退款 ' + b + ' 吗？',
  ]) {
    const v = await open()
    await v.send(text)
    await v.send(b)
    assert.ok(!v.current(), text)
  }
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    Array(4).fill(b),
  )
})

test('仅询价且明确不办理时撤回点名的旧申请，不能继续批准', async (t) => {
  const { open, env, traffic } = await fixture(t)
  const v = await open()
  await v.send('申请退款 ' + a)
  const id = v.current().id
  await v.send('退款 ' + a + '，需要手续费吗？')
  await v.send('只询价，不办理退款 ' + a)
  await env.reopenWorkspace()
  assert.equal(v.current().status, 'cancelled')
  await env.admin.call('/tasks/' + id + '/approve', {}, 400)
  assert.equal(v.current().attempts, 0)
  assert.equal(traffic.length, 0)
})
