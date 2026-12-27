import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, good, orderId as a, other as b, capabilityId as warehouse } from './connectorFixture.ts'
import { feeEvidence } from '../server/feeEvidence.ts'
import { seed } from '../server/seed.ts'
import { planTurn } from '../server/intent.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { evaluateSandbox } from '../server/sandbox.ts'
import { simulate } from '../server/explorationChecks.ts'
import { replayTextReader } from '../server/replayText.ts'
import { keywordScore } from '../intentTerms.ts'

const fee = '退款 ' + a + '，需要手续费吗？'
const consult = 'knowledge.query'
const calls = (plans: ReturnType<typeof planTurn>) => plans.flatMap((p) => p.calls.map((c) => c.id))

test('服务名和费用、办理资格不可拆成两项，预览、正式对话、沙盒与分叉均不提交', async (t) => {
  const { env, open, admin, traffic } = await fixture(t)
  for (const text of [
    fee,
    '退款 ' + a + '，是不是要收钱',
    '办理返款 ' + a + ' 是否收费？',
    '退款订单号是 ' + a + '，会扣10元手续费吗？',
    '退款 ' + a + '，先核对金额',
    '退款 ' + a + '，先把费用告诉我',
    '能不能办理退款 ' + a + '？',
    '订单 ' + a + ' 修改收货地址为上海市杨浦区锦江路8号，要钱吗？',
    '取消订单 ＳＣ２０２６０５１８，能 办 吗',
    '退货 ' + a + '，先查费用',
    'Refund ' + a + ', any fees?',
    'Cancel order ' + a + ', can this be done?',
    'Refund ' + a + ', how much would I get back?',
    '退款 ' + a + '，能退不？',
  ]) {
    const { send, jobs, session, id } = await open()
    const state = env.store.state
    await send(text)
    const sample = {
      text,
      id: 'row',
      expected: consult,
      agentId: 'mia',
      origin: { kind: 'turn' as const, sessionId: id, messageId: session().messages[0].id },
    }
    for (const plans of [planTurn(state, 'mia', text), prepareEvaluations(state)(sample).plan()]) {
      assert.deepEqual(calls(plans), [consult], text)
      assert.deepEqual(plans[0].intent.entities, {}, text)
    }
    assert.deepEqual(
      jobs().map((j) => j.capabilityId),
      [consult],
      text,
    )
    assert.equal(jobs()[0].input.text, text)
    assert.equal(evaluateSandbox({ ...state, evaluations: [sample] }, { tools: {} })[0].actual, consult)
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: id,
      messageId: sample.origin.messageId,
      inputs: [text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    await send(a)
    assert.ok(jobs().every((j) => [consult, 'order.query'].includes(j.capabilityId)))
  }
  assert.equal(traffic.length, 0)
})

test('手续费不能串用其他业务的条款，费用别名保留知识来源，重启后只返回匹配的最新版本', async (t) => {
  const { env, open, admin, traffic } = await fixture(t)
  const update = async (content: string) =>
    admin.call(
      '/knowledge/tenant/documents/fee',
      { title: '退款手续费', keywords: ['退款', '手续费', '退款需要手续费'], content, publish: true },
      200,
      'PUT',
    )
  const ask = async (text: string) => {
    const v = await open()
    await v.send(text)
    assert.deepEqual(
      v.jobs().map((j) => j.capabilityId),
      [consult],
    )
    const answer = v.session().messages.at(-1)!
    return answer
  }
  const old = '退款手续费按每笔三元计收。'
  await update(old)
  for (const question of [fee, '退款 ' + a + '，是否收费？', '办理返款 ' + a + ' 手续费多少？']) {
    const answer = await ask(question)
    assert.equal(answer.text, old, question)
    assert.equal(answer.source?.title, '退款手续费')
  }
  for (const action of ['取消订单 ' + a, '修改收货地址 ' + a, '']) {
    const q = action + ' 需要手续费吗？'
    const answer = await ask(q.trim())
    assert.equal(answer.source, undefined, q)
    assert.ok(!answer.text.includes(old))
    assert.deepEqual(await admin.call('/knowledge/search', { query: q.trim() }), [])
  }
  await admin.call(
    '/knowledge/tenant/documents/member-fee',
    {
      title: '会员退款手续费',
      keywords: ['会员退款', '退款', '手续费'],
      content: '会员退款手续费每笔一元。',
      publish: true,
    },
    200,
    'PUT',
  )
  assert.equal((await ask('会员' + fee)).text, '会员退款手续费每笔一元。')
  assert.equal((await ask(fee)).text, old)
  for (const group of ['非会员', '我不是会员', '金卡会员', '会员和非会员']) {
    const reply = await ask(group + fee)
    assert.equal(reply.source, undefined, group)
    assert.doesNotMatch(reply.text, /每笔/)
  }
  for (const [group, title] of [
    ['我不是金卡会员', '金卡会员'],
    ['非金卡会员', '金卡会员'],
    ['不是VIP会员', 'VIP会员'],
    ['没有开通会员', '会员'],
    ['会员已过期', '会员'],
    ['not a member ', 'member '],
  ]) {
    const policy = feeEvidence(group + fee, env.store.state.rules)!
    assert.equal(policy.matches(title + '退款手续费', '退款手续费每笔一元。'), false, group)
  }
  assert.equal(
    feeEvidence('会员' + fee, env.store.state.rules)!.matches('退款手续费', '退款手续费每笔三元，会员除外。'),
    false,
  )
  await update('退款手续费按每笔二元计收。')
  await env.reopenWorkspace()
  assert.equal((await ask(fee)).text, '退款手续费按每笔二元计收。')
  assert.equal(traffic.length, 0)
})

test('查物流与询价各取原分句，否定中的前置订单对象不能变成退款、改址或别名变更', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const term of ['退款', '修改收货地址为上海市虹口区建设路2号', '办理返款']) {
    const v = await open()
    await v.send('不要订单 ' + a + ' ' + term + '，只查订单 ' + b)
    assert.deepEqual(
      v.jobs().map((j) => [j.capabilityId, j.input.orderId]),
      [['order.query', b]],
      term,
    )
  }
  for (const clause of [
    '退款 ' + a + '，能办吗？',
    '取消订单 ' + a + '，先查费用',
    '办理返款 ' + a + '，是否收费？',
  ]) {
    const v = await open()
    await v.send('查物流 ' + b + '，' + clause)
    const query = v.jobs().find((j) => j.capabilityId === 'logistics.query')!
    assert.equal(query.input.text, '查物流 ' + b)
    assert.equal(query.input.orderId, b)
    assert.equal(query.status, 'completed')
    const info = v.jobs().find((j) => j.capabilityId === consult)!
    assert.ok(!String(info.input.text).includes(b))
    assert.equal(v.jobs().length, 2)
  }
  assert.equal(env.store.state.orders![0].status, '未发货')
  assert.equal(traffic.length, 0)
})

test('询价要求人工只走转接，知识规则禁用、未授权、DSL 固定变更与无凭据模板均不代办', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const q of [
    '退款 ' + a + ' 要钱吗？我想找客服核实一下',
    '转人工核实，请先查退款 ' + a + ' 是否收费',
  ]) {
    const v = await open()
    await v.send(q)
    assert.equal(v.session().status, 'human')
    assert.deepEqual(
      v.jobs().map((j) => j.capabilityId),
      ['human.transfer'],
    )
  }
  for (const mode of ['disabled', 'revoked', 'write', 'template', 'claim']) {
    const state = structuredClone(env.store.state)
    const rule = state.rules.find((r) => r.type === consult)!
    const mia = state.agents.find((x) => x.id === 'mia')!
    const flow = state.flows[0]
    mia.flowId = flow.id
    if (mode === 'disabled') rule.enabled = false
    if (mode === 'revoked') mia.capabilityIds = mia.capabilityIds.filter((id) => id !== consult)
    if (mode === 'write') flow.nodes.find((n) => n.id === 'call')!.value = warehouse
    const claim = '退款成功，免收手续费。'
    if (mode === 'template' || mode === 'claim') {
      flow.nodes.find((n) => n.type === 'reply')!.value = claim
      if (mode === 'template') {
        const next = flow.edges.find((e) => e.source === 'call')!.target
        for (const e of flow.edges) if (e.target === 'call') e.target = next
      }
    }
    const plans = planTurn(state, 'mia', fee)
    assert.ok(!plans.some((p) => p.reply?.includes(claim)), mode)
    assert.deepEqual(calls(plans), mode === 'claim' ? [consult] : [], mode)
  }
  assert.equal(traffic.length, 0)
})

test('原话和补号链优先于截短的旧审批，重启、预演和正式批准均无仓库投递', async (t) => {
  const { env, open, traffic } = await fixture(t)
  for (const split of [false, true]) {
    const v = await open()
    await v.send(split ? '退款' : '退款 ' + a)
    if (split) await v.send(a)
    const task = v.current()
    v.session().messages[0].text = split ? '退款，先查费用' : fee
    await env.reopenWorkspace()
    const job = env.store.state.tasks.find((j) => j.id === task.id)!
    assert.ok(simulate(env.store.state, job).checks.some((c) => c.status === 'blocked'))
    const done = await v.approve()
    assert.deepEqual([done.status, done.attempts], ['failed', 0])
  }
  assert.equal(traffic.length, 0)
})

test('完整确认费用仅解除本次报价限制，发货条件和缺少单号的情形仍不能越权', async (t) => {
  const { env, open, traffic, response } = await fixture(t)
  response.body = good
  for (const text of [
    '我已确认手续费，请直接办理退款 ' + a,
    '费用已确认，请提交退款 ' + a,
    'I accept the fee. Please refund ' + a + '.',
  ]) {
    const v = await open()
    await v.send()
    await v.send('先查费用')
    await env.reopenWorkspace()
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.capabilityId === warehouse)
        .map((j) => j.status),
      ['waiting_approval', 'cancelled'],
      text,
    )
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.equal(traffic.length, 3)
  for (const text of [
    '费用已确认，请退款',
    '费用已确认，请退款 ' + a + '？',
    '我没有确认费用，请退款 ' + a,
    '只有免手续费才退款 ' + a,
  ]) {
    const v = await open()
    await v.send(text)
    assert.equal(v.jobs().filter((j) => j.capabilityId === warehouse).length, 0, text)
  }
  const limited = await open()
  await limited.send()
  await limited.send('仅限未发货')
  await limited.send('费用已确认，请退款 ' + a)
  assert.ok(limited.jobs().every((j) => j.capabilityId !== warehouse || j.status === 'cancelled'))
  assert.equal(traffic.length, 3)
})

test('回放词项得分按原文和当前词表复核，原地编辑、同分换词、禁用和重排不复用旧匹配', () => {
  const state = seed(false)
  const question = '预约积分返还'
  const read = replayTextReader()
  const rule = state.rules.find((r) => r.type === consult)!
  const words = ['积分', '预约']
  for (let i = 0; i < 70; i++) {
    for (const key of ['积分', '不存在', '  预约积分  ', 'İ', '返还', '预约']) {
      words[0] = key
      words[1] = i % 2 ? '其他' : '预约'
      for (const text of [question, '预约', '返还']) {
        const info = read(text)!
        assert.equal(info.score(i, words), keywordScore(text.toLowerCase(), words))
      }
    }
  }
  const row = { id: 'row', text: question, agentId: 'mia', expected: consult }
  const prepare = prepareEvaluations(state)
  for (let i = 0; i < 10; i++) {
    rule.keywords[0] = i % 2 ? '积分' : '其他'
    rule.enabled = i % 3 !== 0
    state.rules.reverse()
    assert.deepEqual(calls(prepare(row).plan()), calls(planTurn(state, 'mia', question)))
  }
})
