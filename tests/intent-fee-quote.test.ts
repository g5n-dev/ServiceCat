import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, other as b, orderId as a } from './connectorFixture.ts'
import { simulate } from '../server/explorationChecks.ts'
import { planTurn } from '../server/intent.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'

const ask = '北京门店退款 ' + b + ' 手续费多少？'
const reject = '我不同意手续费，暂时不办退款 ' + b
const approve = '费用已确认，请办理返款 ' + b
const quoted = '我接受刚才的报价，申请退款 ' + b
const warning = /报价.*(?:失效|无法核实).*重新查询/

async function setup(t: TestContext) {
  const f = await fixture(t)
  const put = async (amount: string, key = 'fee', scope = '北京门店', extra = {}) => {
    const title = scope + '退款手续费'
    await f.admin.call(
      '/knowledge/tenant/documents/' + key,
      {
        title,
        content: title + '每笔' + amount + '元。',
        keywords: ['退款', '手续费'],
        publish: true,
        ...extra,
      },
      200,
      'PUT',
    )
  }
  await put('五')
  const start = async () => {
    const v = await f.open()
    await v.send(ask)
    assert.equal(v.session().messages.at(-1)!.text, '北京门店退款手续费每笔五元。')
    await v.send(reject)
    return v
  }
  return { ...f, put, start }
}

test('报价来自顾客实际看到的同单答复，按当前检索核对，重启后仍可批准且连接器只见原始指令', async (t) => {
  const { start, admin, guest, env, traffic, put } = await setup(t)
  const v = await start()
  await v.send(approve)
  const quote = v.session().intents.at(-1)?.feeQuote
  assert.ok(quote)
  assert.equal(quote.messageId, v.session().messages[0].id)
  assert.equal(quote.replyId, v.session().messages[1].id)
  const lookup = v.jobs().find((j) => j.id === quote.taskId)!
  assert.equal(lookup.capabilityId, 'knowledge.query')
  assert.equal(quote.revision, (lookup.result as { documentRevision: string }).documentRevision)
  const path = v.path() + '/fee-quote'
  assert.equal((await guest.request(path)).status, 403)
  await put('十', 'other', '上海门店')
  await env.reopenWorkspace()
  const res = await admin.request(path)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const data = await res.json()
  assert.equal(data.valid, true)
  assert.deepEqual(data.ref, quote)
  assert.equal((await v.approve()).status, 'completed')
  assert.equal(traffic.length, 1)
  assert.deepEqual(traffic[0].body, { intent: 'service.credit', orderId: b, text: approve })
})

test('同单报价变价后不送审，原话回放也不能把新金额代入旧确认，重新核价后才可送审', async (t) => {
  const { start, put, env, admin, traffic } = await setup(t)
  const v = await start()
  await put('十五')
  await v.send(approve)
  assert.equal(v.current(), undefined)
  assert.match(v.session().messages.at(-1)!.text, warning)
  const m = v.session().messages.findLast((m) => m.role === 'user')!
  const branch = await admin.call('/evaluations/branch', {
    sessionId: v.id,
    messageId: m.id,
    inputs: [approve],
    sandbox: { tools: {} },
  })
  assert.deepEqual(branch.original, branch.branch[0])
  assert.deepEqual(branch.original.jobs, [])
  const replay = prepareEvaluations(env.store.state)({
    id: 'quote',
    agentId: 'mia',
    text: approve,
    expected: 'unknown',
    origin: { kind: 'turn', messageId: m.id, sessionId: v.id },
  }).plan()
  assert.deepEqual(
    replay.flatMap((r) => r.calls),
    [],
  )
  await v.send(ask)
  assert.match(v.session().messages.at(-1)!.text, /十五元/)
  await v.send(quoted)
  assert.equal(v.current().status, 'waiting_approval')
  assert.equal((await v.approve()).status, 'completed')
  assert.equal(traffic.length, 1)
})

for (const change of ['同价新版本', '变价', '条款冲突', '知识撤权', '答复中断', '错单', '没有报价关联']) {
  test('审批前出现' + change + '，重启后旧确认不可执行，零次投递', async (t) => {
    const { env, admin, start, put, traffic } = await setup(t)
    const v = await start()
    await v.send(approve)
    assert.equal(v.current().status, 'waiting_approval')
    if (change === '同价新版本') await put('5')
    if (change === '变价') await put('十五')
    if (change === '条款冲突') await put('十五', 'other')
    if (change === '知识撤权') {
      const agent = env.store.state.agents[0]
      await admin.call('/agents', {
        ...agent,
        capabilityIds: agent.capabilityIds.filter((k) => k !== 'knowledge.query'),
      })
    }
    if (change === '答复中断') v.session().messages[1].interrupted = true
    if (change === '错单') v.session().messages[0].text = ask.replace(b, a)
    if (change === '没有报价关联') delete v.session().intents.at(-1)!.feeQuote
    await env.reopenWorkspace()
    const info = await admin.call(v.path() + '/fee-quote')
    assert.equal(info.valid, false)
    assert.equal(info.ref, undefined)
    assert.ok(
      simulate(env.store.state, v.current()).checks.some((c) => c.kind === 'plan' && c.status === 'blocked'),
    )
    const done = await v.approve()
    assert.deepEqual([done.status, done.attempts], ['failed', 0])
    if (change !== '没有报价关联') assert.match(v.session().messages.at(-1)!.text, warning)
    assert.equal(traffic.length, 0)
  })
}

test('提及刚才的报价需要可核实的先行词，异单、异操作、通用报价都不代签', async (t) => {
  const { open, env, traffic } = await setup(t)
  assert.deepEqual(
    planTurn(env.store.state, 'mia', quoted).flatMap((r) => r.calls),
    [],
  )
  for (const first of ['', ask.replace(b, a), ask.replace('退款', '取消订单'), ask.replace(b, '')]) {
    const v = await open()
    if (first) await v.send(first)
    await v.send(quoted)
    assert.equal(v.current(), undefined)
    assert.match(v.session().messages.at(-1)!.text, warning)
  }
  assert.equal(traffic.length, 0)
})

test('最新会员追问有独立凭证，另一单与前一门店的改价不影响当前确认', async (t) => {
  const { open, admin, traffic, put } = await setup(t)
  await put('七', 'vip', '北京门店会员')
  const v = await open()
  await v.send(ask)
  await v.send('那会员呢？')
  const reply = v.session().messages.at(-1)!
  assert.match(reply.text, /七元/)
  await v.send(ask.replace(b, a))
  await put('十五')
  await v.send(quoted)
  const ref = v.session().intents.at(-1)?.feeQuote
  assert.equal(ref?.replyId, reply.id)
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, true)
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => r.body.orderId),
    [b],
  )
})

test('仅重询不改变待审，明确接受新价后撤掉旧审批，跨别名只投递一次', async (t) => {
  const { start, admin, env, put, traffic } = await setup(t)
  const v = await start()
  await v.send(approve)
  const prior = v.current().id
  const first = v.session().intents.at(-1)!.feeQuote
  await put('十五')
  await env.reopenWorkspace()
  await v.send(ask)
  const reply = v.session().messages.at(-1)!
  assert.match(reply.text, /十五元/)
  assert.equal(v.current().id, prior)
  assert.equal(v.current().status, 'waiting_approval')
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, false)
  await v.send(quoted)
  const latest = v.current()
  assert.notEqual(latest.id, prior)
  assert.equal(latest.status, 'waiting_approval')
  const current = v.session().intents.at(-1)!.feeQuote
  assert.ok(current)
  assert.equal(current.replyId, reply.id)
  assert.notEqual(first?.revision, current.revision)
  assert.match(v.session().messages.at(-1)!.text, /原报价.*撤回/)
  assert.deepEqual(
    v
      .jobs()
      .filter((j) => j.id === prior)
      .map((j) => [j.status, j.attempts]),
    [['cancelled', 0]],
  )
  await admin.call('/tasks/' + prior + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
  await env.reopenWorkspace()
  assert.equal((await v.approve()).status, 'completed')
  assert.deepEqual(
    traffic.map((r) => [r.body.orderId, r.body.text]),
    [[b, quoted]],
  )
})

test('新问价没有命中时不能回套旧价，明确确认同一版本不能再开一笔审批', async (t) => {
  const { start, admin, traffic } = await setup(t)
  const v = await start()
  await v.send(ask.replace('北京', '南京'))
  await v.send(approve)
  assert.equal(v.current(), undefined)
  assert.match(v.session().messages.at(-1)!.text, warning)
  await v.send(ask)
  await v.send(approve)
  const first = v.current().id
  await v.send(ask)
  await v.send(quoted)
  assert.equal(v.current().id, first)
  assert.equal(v.jobs().filter((j) => j.status === 'waiting_approval').length, 1)
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, true)
  assert.equal((await v.approve()).status, 'completed')
  assert.equal(traffic.length, 1)
})
