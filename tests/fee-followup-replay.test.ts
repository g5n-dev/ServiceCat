import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Evaluation } from '../shared.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { fixture, orderId, other } from './connectorFixture.ts'

const action = 'knowledge.query'
const question = (id: string) => '退款 ' + id + '，需要手续费吗？'
const texts = [question(orderId), '北京门店的', '那会员呢？', '那上海门店呢？']
const titles = [
  '退款手续费',
  '北京门店退款手续费',
  '北京门店会员退款手续费',
  '上海门店会员退款手续费',
  '上海门店退款手续费',
  '上海门店非会员退款手续费',
]
const content = (i: number, rate = '一二三四五六'[i]) => titles[i] + '按每笔' + rate + '元计收。'
const sandbox = { tools: {} }

async function setup(t: TestContext) {
  const f = await fixture(t)
  const publish = (i: number, rate?: string) =>
    f.admin.call(
      '/knowledge/tenant/documents/fee' + i,
      { title: titles[i], keywords: ['退款', '手续费', titles[i]], content: content(i, rate), publish: true },
      200,
      'PUT',
    )
  for (let i = 0; i < titles.length; i++) await publish(i)
  const journal = () => {
    const { sessions, tasks, orders, modelUsage } = f.env.store.state
    return structuredClone([sessions, tasks, orders, modelUsage])
  }
  return { ...f, publish, journal }
}

test('收费追问逐轮承接，重启后替换门店保留会员，分叉只读锚点前文并读取最新知识', async (t) => {
  const { env, admin, open, publish, journal, traffic } = await setup(t)
  const v = await open()
  const sources: string[] = []
  for (const [i, text] of texts.entries()) {
    if (i === 3) await env.reopenWorkspace()
    await v.send(text)
    const { messages, intents } = v.session()
    const current = messages.findLast((m) => m.role === 'user')!
    const answer = messages.at(-1)!
    assert.equal(current.text, text)
    assert.equal(answer.text, content(i), text)
    assert.equal(answer.source?.title, titles[i])
    const own = intents.filter((intent) => intent.messageId === current.id)
    assert.deepEqual(
      own.map((intent) => intent.type),
      [action],
    )
    assert.deepEqual(own[0].entities, {})
    const query = i ? titles[i] : text
    if (i) assert.deepEqual(own[0].feeFollowUp, { messageId: sources[i - 1], query })
    const jobs = v.jobs().filter((j) => j.intentId === own[0].id)
    assert.deepEqual(
      jobs.map((j) => [j.capabilityId, j.input.text]),
      [[action, query]],
    )
    assert.equal(jobs[0].input.orderId, undefined)
    assert.equal(v.jobs().length, i + 1)
    sources.push(current.id)
  }
  await publish(2, '六')
  await env.reopenWorkspace()
  const saved = journal()
  const run = (inputs: string[]) =>
    admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: sources[2],
      inputs,
      sandbox,
    })
  const { contextCount, original, branch } = await run(texts.slice(2))
  assert.equal(contextCount, 2)
  assert.equal(original.reply, content(2, '六'))
  assert.deepEqual(original, branch[0])
  assert.equal(branch[1].reply, content(3))
  // Moving the branch change ahead of the tier must not inherit the
  // original member answer or the later Shanghai user message.
  const alternate = await run([texts[3], texts[2], '那非会员呢？', texts[2]])
  assert.deepEqual(alternate.original, original)
  assert.equal(alternate.branch[0].reply, content(4))
  assert.equal(alternate.branch[1].reply, content(3))
  assert.equal(alternate.branch[2].reply, content(5))
  assert.equal(alternate.branch[3].reply, content(3))
  assert.deepEqual(journal(), saved)
  assert.equal(traffic.length, 0)
})

test('同一句会员追问按两个会话分别取门店，正式批次、预览和沙盒共用来源，修改文字即单独测试', async (t) => {
  const { env, admin, open, journal, traffic } = await setup(t)
  const cases = new Map<string, string>()
  for (const [id, location, title] of [
    [orderId, texts[1], titles[2]],
    [other, '上海门店的', titles[3]],
  ]) {
    const v = await open()
    for (const text of [question(id), location, texts[2]]) await v.send(text)
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    const { ids } = await admin.call('/evaluations/collect', {
      agentId: 'mia',
      source: { kind: 'turn', sessionId: v.id },
      rows: [{ id: anchor.id, text: anchor.text, expected: action }],
    })
    assert.equal(ids.length, 1)
    cases.set(ids[0], title)
    await v.send('营业时间')
  }
  assert.equal(cases.size, 2)
  await env.reopenWorkspace()
  const saved = journal()
  const prepare = prepareEvaluations(env.store.state)
  const formal: Evaluation[] = await admin.call('/evaluations/run', { ids: [...cases.keys()] })
  assert.equal(formal.length, 2)
  const rehearsed = await admin.call('/evaluations/run', { sandbox })
  for (const row of formal) {
    assert.equal(row.actual, action)
    assert.equal(row.passed, true)
    assert.equal(row.text, texts[2])
    const query = cases.get(row.id)!
    const context = prepare(row)
    assert.equal(context.contextCount, 2)
    const plans = context.plan()
    assert.equal(plans.length, 1)
    assert.equal(plans[0].inputText, query)
    assert.equal(plans[0].intent.feeFollowUp?.query, query)
    assert.deepEqual(plans[0].intent.entities, {})
    assert.deepEqual(
      plans[0].calls.map((c) => c.id),
      [action],
    )
    const preview = (text: string) =>
      admin.call('/preview', { previous: row, evaluationId: row.id, text, agentId: row.agentId })
    const original = await preview(row.text)
    assert.equal(original.contextCount, 2)
    assert.equal(original.intent.feeFollowUp?.query, query)
    const changed = await preview(texts[3])
    assert.equal(changed.contextCount, undefined)
    assert.equal(changed.intent.feeFollowUp, undefined)
    const result = rehearsed.find((r: Evaluation) => r.id === row.id)
    assert.equal(result.actual, action)
    assert.equal(result.passed, true)
    assert.equal(result.contextCount, 2)
    assert.deepEqual(result.origin, row.origin)
    assert.deepEqual(result.steps, [])
  }
  assert.deepEqual(journal(), saved)
  assert.equal(traffic.length, 0)
})

for (const gap of ['营业时间', '谢谢', '嗯']) {
  const keep = gap === '嗯'
  test('“' + gap + '”后实时、离线和分叉都' + (keep ? '保留门店和业务限定' : '结束上次询价'), async (t) => {
    const { open, env, admin, traffic } = await setup(t)
    const v = await open()
    for (const text of [...texts.slice(0, 2), gap, texts[2]]) await v.send(text)
    const { messages, intents } = v.session()
    const current = messages.findLast((m) => m.role === 'user')!
    const live = intents.find((i) => i.messageId === current.id)!
    if (gap !== '营业时间')
      assert.equal(messages.find((m) => m.role === 'user' && m.text === gap)?.caseInfo?.backchannel, true)
    if (keep) {
      const basis = messages.find((m) => m.role === 'user' && m.text === texts[1])!
      assert.deepEqual(live.feeFollowUp, { messageId: basis.id, query: titles[2] })
      assert.equal(messages.at(-1)!.text, content(2))
    } else {
      assert.equal(live.feeFollowUp, undefined)
      assert.doesNotMatch(messages.at(-1)!.text, /退款手续费|每笔/)
    }
    const origin = { kind: 'turn' as const, sessionId: v.id, messageId: current.id }
    const context = prepareEvaluations(env.store.state)({
      origin,
      agentId: 'mia',
      text: current.text,
      id: 'isolated',
      expected: live.type,
    })
    assert.equal(context.contextError, undefined)
    assert.equal(context.contextCount, gap === '营业时间' ? 3 : 2)
    const [plan] = context.plan()
    assert.equal(plan.intent.type, live.type)
    assert.equal(plan.intent.feeFollowUp?.query, live.feeFollowUp?.query)
    assert.ok(v.jobs().every((j) => j.capabilityId === action))
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: current.id,
      inputs: [current.text],
      sandbox,
    })
    assert.deepEqual(original, branch[0])
    assert.equal(original.reply, messages.at(-1)!.text)
    assert.equal(traffic.length, 0)
  })
}

test('审批中的知识申请只能承接筛选条件，每轮重新送审，取消后不能靠旧问题恢复', async (t) => {
  const { env, admin, open, journal, traffic } = await setup(t)
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  for (const decision of ['waiting', 'approve', 'cancel']) {
    const v = await open()
    await v.send(texts[0])
    const first = v.jobs()[0]
    assert.equal(first.status, 'waiting_approval')
    if (decision !== 'waiting') await admin.call('/tasks/' + first.id + '/' + decision, {})
    await v.send(texts[1])
    const current = v.session().messages.findLast((m) => m.role === 'user')!
    const reply = v.session().messages.at(-1)!
    const latest = v.jobs().filter((j) => j.id !== first.id)
    assert.equal(reply.source, undefined)
    assert.doesNotMatch(reply.text, /每笔/)
    if (decision === 'cancel') {
      assert.equal(latest.length, 0)
      assert.equal(v.session().intents.at(-1)?.feeFollowUp, undefined)
      continue
    }
    assert.deepEqual(
      latest.map((j) => [j.capabilityId, j.input.text, j.status, j.attempts]),
      [[action, titles[1], 'waiting_approval', 0]],
    )
    const saved = journal()
    const origin = { kind: 'turn' as const, sessionId: v.id, messageId: current.id }
    const [plan] = prepareEvaluations(env.store.state)({
      origin,
      id: 'approval',
      text: current.text,
      agentId: 'mia',
      expected: action,
    }).plan()
    assert.equal(plan.inputText, titles[1])
    assert.deepEqual(
      plan.calls.map((c) => [c.id, c.approval]),
      [[action, true]],
    )
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: current.id,
      inputs: [current.text, texts[2]],
      sandbox,
    })
    assert.deepEqual(original, branch[0])
    for (const row of branch) {
      assert.deepEqual(row.jobs, [{ capabilityId: action, status: 'waiting_approval' }])
      assert.match(row.reply, /审批/)
      assert.doesNotMatch(row.reply, /每笔/)
    }
    assert.deepEqual(journal(), saved)
    await admin.call('/tasks/' + latest[0].id + '/approve', {})
    assert.equal(v.session().messages.at(-1)!.text, content(1))
    assert.equal(
      v.jobs().find((j) => j.id === first.id)?.status,
      decision === 'waiting' ? 'waiting_approval' : 'completed',
    )
  }
  assert.equal(traffic.length, 0)
})

test('询价后的门店澄清或否认不会留出退款补号，另一单裸号在重启与重放后也不写', async (t) => {
  const { env, admin, open, traffic } = await setup(t)
  for (const qualify of ['只想问，北京门店的退款', '我问的是北京门店的退款', '北京门店的，没说退款']) {
    const v = await open()
    await v.send(texts[0])
    await v.send(qualify)
    await env.reopenWorkspace()
    await v.send(other)
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    const origin = { kind: 'turn' as const, sessionId: v.id, messageId: anchor.id }
    const plans = prepareEvaluations(env.store.state)({
      id: 'bare',
      agentId: 'mia',
      text: other,
      expected: 'order.query',
      origin,
    }).plan()
    const allowed = [action, 'order.query']
    assert.ok(
      v.jobs().every((j) => allowed.includes(j.capabilityId)),
      qualify,
    )
    assert.ok(
      plans.every((p) => p.calls.every((c) => allowed.includes(c.id))),
      qualify,
    )
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: anchor.id,
      inputs: [other],
      sandbox,
    })
    assert.deepEqual(original, branch[0])
    assert.deepEqual(
      original.jobs.map((j: { capabilityId: string }) => j.capabilityId),
      plans.flatMap((p) => p.calls.map((c) => c.id)),
    )
  }
  assert.equal(traffic.length, 0)
})

test('前一轮或当前轮带附件时不补入询价条件，实时、正式评测与分叉一致', async (t) => {
  const { env, guest, admin, open, traffic } = await setup(t)
  const attachment = { name: '说明.txt', mime: 'text/plain', url: 'data:text/plain;base64,QQ==' }
  for (const at of [0, 1]) {
    const v = await open()
    for (const [i, text] of texts.slice(0, 2).entries()) {
      if (at === i) await guest.call('/sessions/' + v.id + '/messages', { text, attachments: [attachment] })
      else await v.send(text)
    }
    const anchor = v.session().messages.findLast((m) => m.role === 'user')!
    assert.equal(v.session().intents.at(-1)?.feeFollowUp, undefined)
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /每笔/)
    const { original, branch } = await admin.call('/evaluations/branch', {
      sessionId: v.id,
      messageId: anchor.id,
      inputs: [anchor.text],
      sandbox,
    })
    assert.deepEqual(original, branch[0])
    assert.doesNotMatch(original.reply, /每笔/)
    const plans = prepareEvaluations(env.store.state)({
      id: 'attachment',
      agentId: 'mia',
      text: anchor.text,
      expected: 'unknown',
      origin: { kind: 'turn', sessionId: v.id, messageId: anchor.id },
    }).plan()
    assert.ok(plans.length)
    assert.equal(plans[0].intent.feeFollowUp, undefined)
    assert.deepEqual(
      plans.flatMap((p) => p.calls.map((c) => c.id)),
      original.jobs.map((j: { capabilityId: string }) => j.capabilityId),
    )
  }
  assert.equal(traffic.length, 0)
})
