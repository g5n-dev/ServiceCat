import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, capabilityId, orderId as a, other as b } from './connectorFixture.ts'
import { planTurn } from '../server/intent.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { simulate } from '../server/explorationChecks.ts'

test('报价上限、待协商和拒绝承担费用不能进入写 DSL，预览、评测、分叉、真实会话一致', async (t) => {
  const { env, open, admin, traffic } = await fixture(t)
  for (const text of [
    '申请退款 ' + b + '，手续费最多一元',
    '手续费必须是0，帮我办理返款 ' + b,
    '退款 ' + b + '，我不愿意付钱',
    '我只接受免费办理，取消订单 ' + b,
    '修改收货地址 ' + b + ' 为北京测试路23号，费用有争议',
    '手续费还没谈妥，请退款 ' + b,
    '申请退款 ' + b + '，最多扣一块',
    '我不同意收取额外费用以外的条款，算了，请直接给我退款 ' + b,
  ]) {
    const v = await open()
    await v.send('退款 ' + a + '，需要手续费吗？')
    assert.deepEqual(
      planTurn(env.store.state, 'mia', text).flatMap((p) => p.calls),
      [],
      text,
    )
    await v.send(text)
    const user = v.session().messages.findLast((m) => m.role === 'user')!
    const reply = v.session().messages.at(-1)!.text
    assert.match(reply, /费用条件尚未核实/, text)
    if (text.includes('条款')) assert.ok(reply.includes('费用已确认，请退款 ' + b))
    const plans = prepareEvaluations(env.store.state)({
      id: 'fee-cap',
      agentId: 'mia',
      text,
      expected: 'unknown',
      origin: { kind: 'turn', sessionId: v.id, messageId: user.id },
    }).plan()
    assert.deepEqual(
      plans.flatMap((p) => p.calls),
      [],
      text,
    )
    const branch = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: user.id,
      inputs: [text, b],
      sandbox: { tools: {} },
    })
    assert.deepEqual(branch.original, branch.branch[0], text)
    for (const turn of branch.branch)
      assert.ok(
        turn.jobs.every((j: { capabilityId: string }) => j.capabilityId === 'order.query'),
        text,
      )
    assert.ok(
      v.jobs().every((j) => j.capabilityId === 'knowledge.query'),
      text,
    )
  }
  assert.deepEqual(traffic, [])
})

test('拒绝费用会关闭语音旧槽位，重启后单报单号或简单同意不能恢复，明确新申请仍按原文送审', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const phrase of ['费用有争议', '手续费太贵', '手续费还没定', '我没说同意你们扣费']) {
    const v = await open()
    v.session().channel = 'voice'
    await v.send('申请退款')
    await v.send(phrase)
    assert.ok(
      v.session().intents.some((i) => i.status === 'missing' && i.contextClosed),
      phrase,
    )
    await env.reopenWorkspace()
    for (const input of [b, '好', '我同意费用']) await v.send(input)
    assert.ok(!v.current(), phrase)
    const fresh = '我同意手续费，申请退款 ' + b
    await v.send(fresh)
    assert.equal(v.current()?.input.text, fresh)
    assert.equal(v.current().status, 'waiting_approval')
    assert.equal((await v.approve()).status, 'completed')
    await v.send('我不同意扣费，退款 ' + b + ' 处理了吗？')
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /请退款|重新说明/)
    assert.equal(v.jobs().filter((j) => j.capabilityId === capabilityId).length, 1)
  }
  assert.deepEqual(
    traffic.map((x) => x.body.orderId),
    [b, b, b, b],
  )
})

test('质疑授权来源、撤回费用申诉和撤回业务分别处理，不能误撤或新办', async (t) => {
  const { open, traffic } = await fixture(t)
  const v = await open()
  await v.send()
  const id = v.current().id
  for (const phrase of [
    '我有没有同意退款 ' + a + '？',
    '撤回退款 ' + a + ' 的手续费异议',
    '我拒绝撤回退款 ' + a + '，费用另谈',
    '退款 ' + a + ' 不办理的话，收手续费吗？',
    '如果我要撤回退款 ' + a + '，手续费怎么算？',
    '手续费太贵，退款 ' + a + ' 能不能撤回？',
    '我什么时候确认了退款 ' + b + '？',
    '这笔退款 ' + b + ' 是我授权的吗？',
    'Who requested a refund ' + b + '?',
  ]) {
    await v.send(phrase)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId === capabilityId)
        .map((j) => [j.id, j.status]),
      [[id, 'waiting_approval']],
      phrase,
    )
  }
  assert.match(v.session().messages.at(-1)!.text, /授权记录/)
  assert.equal(traffic.length, 0)
})

test('有费用异议时只撤回明示业务，独立物流仍可读，重启和强批后仅投递另一单', async (t) => {
  const { open, admin, traffic, env } = await fixture(t)
  for (const phrase of [
    '我不同意手续费，撤回退款 ' + a,
    '取消我的退款申请 ' + a + '，手续费太贵了',
    '退款 ' + a + '，扣费的话就撤回申请',
    '退款 ' + a + ' 手续费太贵了，我不办了',
  ]) {
    const v = await open()
    await v.send()
    const stopped = v.current().id
    await v.send('申请退款 ' + b)
    const kept = v.current().id
    await v.send('退款 ' + a + '，手续费多少？')
    await v.send(phrase + '，查一下 ' + b + ' 的物流')
    const read = v.jobs().find((j) => j.capabilityId === 'logistics.query')
    assert.equal(read?.input.orderId, b, phrase)
    assert.equal(read?.status, 'completed', phrase)
    assert.doesNotMatch(String(read?.input.text), /退款|手续费/)
    await env.reopenWorkspace()
    assert.equal(v.jobs().find((j) => j.id === stopped)?.status, 'cancelled', phrase)
    assert.equal(v.current().id, kept, phrase)
    await admin.call('/tasks/' + stopped + '/approve', {}, 400)
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.deepEqual(
    traffic.map((x) => x.body.orderId),
    [b, b, b, b],
  )
})

test('旧任务被裁剪掉费用限制时，补单链、模拟预检和真实投递都复核首句', async (t) => {
  const { open, env, traffic } = await fixture(t)
  for (const fill of [false, true]) {
    const v = await open()
    await v.send(fill ? '退款' : '退款 ' + b)
    if (fill) await v.send(b)
    const id = v.current().id
    v.session().messages.find((m) => m.role === 'user')!.text =
      '手续费最多一元，帮我退款' + (fill ? '' : ' ' + b)
    await env.reopenWorkspace()
    const saved = v.jobs().find((j) => j.id === id)!
    assert.ok(
      simulate(env.store.state, saved).checks.some((c) => c.kind === 'plan' && c.status === 'blocked'),
    )
    const r = await v.approve()
    assert.deepEqual([r.status, r.attempts], ['failed', 0])
  }
  assert.equal(traffic.length, 0)
})

test('完整商品原价说明不占用退款单号，退款金额、条件、缺号和独立读仍不能混用', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of [
    '原价100元的耳机，申请退款 ' + b,
    '我的订单价值100元，请正常申请退款 ' + b,
    '商品总价49元，我确认申请退款 ' + b,
    '我刚买了价值100元的商品，现在申请退款 ' + b,
  ]) {
    const v = await open()
    await v.send(text)
    assert.equal(v.current()?.input.orderId, b, text)
    assert.equal((await v.approve()).status, 'completed')
  }
  for (const text of [
    '原价100元，退款20元，查物流 ' + b,
    '商品总价49元，我确认申请退款',
    '商品总价49元，手续费只接受1元，申请退款 ' + b,
    '申请退款100元，查订单 ' + b,
    '原价100元的耳机，申请退款 ' + b + '，未发货才办',
  ]) {
    const v = await open()
    await v.send('查订单 ' + a)
    await v.send(text)
    assert.ok(!v.current(), text)
  }
  assert.deepEqual(
    traffic.map((x) => x.body.orderId),
    [b, b, b, b],
  )
})

test('审批读取追问前重验整条费用来源，取消祖先后即使旧窗口强批也零执行', async (t) => {
  const { open, env, admin, traffic } = await fixture(t)
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  for (const cancel of [0, 1, -1]) {
    const v = await open()
    for (const text of ['退款 ' + a + '，需要手续费吗？', '北京门店的', '那会员呢？', '那上海门店呢？'])
      await v.send(text)
    const jobs = v.jobs().toReversed()
    assert.equal(jobs.length, 4)
    assert.ok(jobs.every((j) => j.status === 'waiting_approval'))
    const target = jobs[2]
    assert.equal(target.input.text, '北京门店会员退款手续费')
    if (cancel >= 0) await admin.call('/tasks/' + jobs[cancel].id + '/cancel', {})
    await env.reopenWorkspace()
    const saved = v.jobs().find((j) => j.id === target.id)!
    assert.equal(
      simulate(env.store.state, saved).checks.find((c) => c.kind === 'plan')?.status,
      cancel >= 0 ? 'blocked' : 'pass',
    )
    await admin.call('/tasks/' + target.id + '/approve', {})
    const final = v.jobs().find((j) => j.id === target.id)!
    assert.deepEqual([final.status, final.attempts], cancel >= 0 ? ['failed', 0] : ['completed', 1])
    if (cancel >= 0) assert.ok(!final.result)
  }
  assert.equal(traffic.length, 0)
})

test('免手续费条件的访客提示说明费用核实路径，保留跨规则的条件约束', async (t) => {
  const { open, traffic } = await fixture(t)
  for (const text of [
    '必须免手续费，申请退款 ' + b,
    '申请退款 ' + b + '，必须免手续费',
    '只有免手续费才退款 ' + b,
  ]) {
    const v = await open()
    await v.send(text)
    const reply = v.session().messages.at(-1)!.text
    assert.match(reply, /无法核实.*费用.*未提交.*人工/, text)
    assert.doesNotMatch(reply, /发货条件/)
    await v.send('办理返款 ' + b)
    assert.ok(!v.current(), text)
  }
  assert.equal(traffic.length, 0)
})
