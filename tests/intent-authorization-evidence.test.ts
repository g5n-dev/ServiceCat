import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, good, orderId as a, other as b, capabilityId } from './connectorFixture.ts'
import { simulate } from '../server/explorationChecks.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { planTurn } from '../server/intent.ts'

const price = '退款 ' + a + '，需要手续费吗？'
const read = new Set(['order.query', 'knowledge.query', 'logistics.query'])

test('只问、未授权和未决定可在动作前后出现，预览、正式会话和分支不会授权', async (t) => {
  const { env, open, admin, traffic } = await fixture(t)
  for (const text of [
    '我不同意退款 ' + b,
    '退款 ' + b + '，还没同意',
    '我没让你办理返款 ' + b,
    '我没有要求取消订单 ' + b,
    '我不曾授权修改收货地址 ' + b + ' 为上海市示例路四号',
    '我只是询价，退款 ' + b,
    '订单 ' + b + ' 退款，我只是问问',
    '取消订单 ' + b + '，仅咨询',
    '我只是想知道退款 ' + b,
    '我只是了解退款 ' + b,
    '不是北京门店退款 ' + b,
    '退款 ' + b + '，不代表我同意',
    '我 还 没 决 定 要 不 要 退 款 ' + b,
    'I did not authorize a refund for ' + b,
    'Refund ' + b + ', just asking',
  ]) {
    const v = await open()
    const preview = planTurn(env.store.state, 'mia', text)
    assert.ok(
      preview.every((p) => p.calls.every((c) => read.has(c.id))),
      text,
    )
    await v.send(price)
    await v.send(text)
    const current = v.session().messages.findLast((m) => m.role === 'user')!
    assert.ok(
      v.jobs().every((job) => read.has(job.capabilityId)),
      text,
    )
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已撤回|已申请|已提交|已退款|等待审批/, text)
    const plans = prepareEvaluations(env.store.state)({
      id: 'denied',
      text,
      agentId: 'mia',
      expected: 'unknown',
      origin: { kind: 'turn', sessionId: v.id, messageId: current.id },
    }).plan()
    assert.ok(
      plans.every((p) => p.calls.every((c) => read.has(c.id))),
      text,
    )
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: current.id,
      inputs: [text, b],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    for (const step of branch)
      assert.ok(
        step.jobs.every((j: { capabilityId: string }) => read.has(j.capabilityId)),
        text,
      )
  }
  assert.equal(traffic.length, 0)
})

test('澄清终止未填的写入槽，不能让裸单号复活它，已提交的其他申请仍可独立审核', async (t) => {
  const { env, open, traffic, response } = await fixture(t)
  response.body = good
  for (const words of [
    '我还没决定要不要退款',
    '我只打听一下退款',
    '我没有要求退款',
    '退款，我还没同意',
    '我不同意退款',
  ]) {
    const v = await open()
    await v.send('申请退款')
    await v.send(words)
    await env.reopenWorkspace()
    await v.send(b)
    assert.ok(
      v.jobs().every((job) => read.has(job.capabilityId)),
      words,
    )
  }
  const v = await open()
  await v.send('申请退款 ' + a)
  const id = v.current().id
  await v.send(price)
  for (const phrase of ['不是会员，我只问退款 ' + b, '退款 ' + b + '，我还没同意', '我仅咨询取消订单 ' + b]) {
    await v.send(phrase)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => !read.has(j.capabilityId))
        .map((j) => [j.id, j.status]),
      [[id, 'waiting_approval']],
    )
  }
  assert.equal(traffic.length, 0)
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [a],
  )
})

test('明确结束咨询再提出完整新申请，仍只为新单产生一次审批', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const preface of [
    '我咨询过了，现在申请退款 ',
    '我 咨 询 过 了，现 在 申 请 退 款 ',
    '我问清楚了，请退款 ',
    '我刚才只是问问，现在确认退款 ',
  ]) {
    const v = await open()
    await v.send(price)
    await v.send(preface + b)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => !read.has(j.capabilityId))
        .map((j) => [j.capabilityId, j.input.orderId, j.status]),
      [[capabilityId, b, 'waiting_approval']],
    )
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [b, b, b, b],
  )
})

test('旧审批即便截去拒绝字样，也必须重新检查原始请求及补单链，重启后零投递', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const split of [false, true]) {
    const v = await open()
    await v.send(split ? '退款' : '退款 ' + b)
    if (split) await v.send(b)
    const id = v.current().id
    v.session().messages.find((m) => m.role === 'user')!.text = split
      ? '只是询价，退款'
      : '退款 ' + b + '，我还没同意'
    await env.reopenWorkspace()
    const saved = env.store.state.tasks.find((j) => j.id === id)!
    assert.ok(simulate(env.store.state, saved).checks.some((c) => c.status === 'blocked'))
    const done = await v.approve()
    assert.deepEqual([done.status, done.attempts], ['failed', 0])
  }
  assert.equal(traffic.length, 0)
})

test('同一轮有拒绝和收费时以明确拒绝的单号为准，不能撤回较新的另一单', async (t) => {
  const { open, traffic, env } = await fixture(t)
  for (const word of [
    '退款 ' + a + '，我没同意，退款如何收费？',
    '我不同意退款 ' + a + '，只问收费',
    '我没授权退款 ' + a + '，查订单 ' + b,
  ]) {
    const v = await open()
    await v.send('申请退款 ' + a)
    const rejected = v.current().id
    await v.send('申请退款 ' + b)
    const kept = v.current().id
    await v.send(price)
    await v.send(word)
    const readJob = v.jobs().find((j) => j.capabilityId === 'order.query')
    if (word.includes('查订单')) assert.equal(readJob?.input.orderId, b)
    await env.reopenWorkspace()
    assert.equal(v.jobs().find((j) => j.id === rejected)?.status, 'cancelled', word)
    assert.equal(v.jobs().find((j) => j.id === kept)?.status, 'waiting_approval', word)
    await env.admin.call('/tasks/' + rejected + '/approve', {}, 400)
    assert.equal(v.jobs().find((j) => j.id === rejected)?.attempts, 0)
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [b, b, b],
  )
})

test('混合问题只查明示的订单或物流，拒绝没有完整单号时不从查单分句借用', async (t) => {
  const { open, traffic, env } = await fixture(t)
  for (const words of [
    '我只问退款 ' + b + '，另外查物流 ' + a,
    '查物流 ' + a + '，我没同意退款',
    '我没授权退款 ' + b + '，再查物流 ' + a,
  ]) {
    const v = await open()
    await v.send('申请退款 ' + a)
    const id = v.current().id
    await v.send(price)
    await v.send(words)
    assert.equal(v.current().id, id)
    assert.equal(v.current().status, 'waiting_approval')
    const lookups = v.jobs().filter((j) => j.capabilityId === 'logistics.query')
    assert.deepEqual(
      lookups.map((j) => j.input.orderId),
      [a],
      words,
    )
    assert.ok(!String(lookups[0].input.text).includes(b))
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    const plans = prepareEvaluations(env.store.state)({
      id: 'explicit-read',
      agentId: 'mia',
      text: words,
      expected: 'logistics.query',
      origin: { kind: 'turn', sessionId: v.id, messageId: anchor.id },
    }).plan()
    assert.deepEqual(
      plans.flatMap((p) => p.calls.map((c) => c.id)),
      ['logistics.query'],
    )
  }
  assert.equal(traffic.length, 0)
})

test('不带单号的拒绝只承接仍有效的同单询价，道谢或告别后不再跨轮取号', async (t) => {
  const { open, env, traffic } = await fixture(t)
  for (const ending of ['', '嗯', '谢谢', '再见']) {
    const v = await open()
    await v.send('申请退款 ' + a)
    const id = v.current().id
    await v.send(price)
    if (ending) await v.send(ending)
    await env.reopenWorkspace()
    await v.send('我没同意退款')
    const closed = ending === '谢谢' || ending === '再见'
    assert.equal(v.jobs().find((j) => j.id === id)?.status, closed ? 'waiting_approval' : 'cancelled', ending)
    if (closed) assert.match(v.session().messages.at(-1)!.text, /完整订单号/)
  }
  assert.equal(traffic.length, 0)
})
