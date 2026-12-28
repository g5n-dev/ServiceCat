import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { orderCondition } from '../server/orderCondition.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { missingPriorRequest, unverifiedOrderReply } from '../server/orderReply.ts'
import { toolAnswer } from '../server/tasks.ts'
import { environment } from './httpFixture.ts'

const id = 'SC20260518',
  other = 'SC20260519'
const refund = '退款 ' + id
const read = 'order.query',
  write = 'order.refund'
async function scenario(t: TestContext, yes: string, no: string, template = '{{result}}') {
  const env = await environment(t)
  const flow = structuredClone(env.store.state.flows[0])
  const node = (key: string) => flow.nodes.find((n) => n.id === key)!
  const start = node('start'),
    branch = node('if'),
    check = node('check'),
    call = node('call'),
    reply = node('reply')
  branch.value = 'text=加急'
  flow.nodes = [start, branch]
  flow.edges = [flow.edges[0]]
  for (const [key, path] of [
    ['yes', yes],
    ['no', no],
  ] as const) {
    let source = 'if'
    const chain = [
      ...(path ? [check] : []),
      ...Array.from(path, (k) => ({ ...call, value: k === 'Q' ? read : write })),
      { ...reply, value: template },
    ]
    for (const [index, step] of chain.entries()) {
      const target = key + index
      flow.nodes.push({ ...step, id: target, x: 200 * (index + 3), y: key === 'yes' ? 0 : 200 })
      flow.edges.push({ id: 'e' + target, source, target, ...(!index && { branch: key }) })
      source = target
    }
  }
  // Keep secondary questions on actual read paths. The fallback branch
  // deliberately models a refund and must not answer a policy question.
  for (const value of [read, 'knowledge.query']) {
    const source = 'trigger-' + value,
      target = 'read-' + value
    flow.nodes.push({ ...start, id: source, value }, { ...call, id: target, value })
    flow.edges.push({ id: 'edge-' + value, source, target })
  }
  await env.admin.call('/flows', flow)
  await env.admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const { id: sessionId } = await env.guest.call('/sessions', { channel: 'chat' }, 201)
  const session = () => env.store.getSession(sessionId)!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === sessionId).reverse()
  const send = async (text: string) => {
    await env.guest.call('/sessions/' + sessionId + '/messages', { text })
    return session().messages.at(-1)!.text
  }
  const decide = async (action = 'approve') => {
    const job = jobs().find((j) => j.status === 'waiting_approval')
    assert.ok(job)
    await env.admin.call('/tasks/' + job.id + '/' + action, {})
  }
  const replay = async (expected: string[]) => {
    const last = session().messages.findLast((m) => m.role === 'user')!
    const before = structuredClone([env.store.state.orders, jobs()])
    const result = prepareEvaluations(env.store.state)({
      id: 'case',
      agentId: 'mia',
      text: last.text,
      expected: write,
      origin: { kind: 'turn', sessionId, messageId: last.id },
    }).plan()
    assert.deepEqual(
      result.flatMap((p) => p.calls.map((c) => c.id)),
      expected,
    )
    const { original, branch } = await env.admin.call('/evaluations/branch', {
      sessionId,
      messageId: last.id,
      inputs: [last.text],
      sandbox: { tools: {} },
    })
    assert.deepEqual(original, branch[0])
    assert.deepEqual(
      original.jobs.map((j: { capabilityId: string }) => j.capabilityId),
      expected,
    )
    assert.deepEqual([env.store.state.orders, jobs()], before)
  }
  return { env, send, decide, jobs, replay }
}

for (const [first, second, approvals, reused] of [
  ['QR', 'R', 1, true],
  ['R', 'QR', 0, true],
  ['QR', 'R', 2, true],
  ['RQ', 'R', 1, true],
  ['Q', 'QR', 1, false],
  ['Q', 'QR', 0, false],
] as const)
  test(`分支从 ${first} 切换 ${second}，已批 ${approvals} 步，仅凭实际写任务判重，重启与历史回放一致`, async (t) => {
    const { env, send, decide, jobs, replay } = await scenario(t, first, second)
    await send('加急' + refund)
    for (let i = 0; i < approvals; i++) await decide()
    const before = jobs().map((j) => j.id)
    await env.reopenWorkspace()
    const reply = await send(refund)
    if (reused)
      assert.deepEqual(
        jobs().map((j) => j.id),
        before,
      )
    if (first.slice(0, approvals).includes('R')) assert.match(reply, /已退款/)
    await replay(reused ? [] : [read, write])
    for (let i = 0; i < 4 && jobs().some((j) => j.status === 'waiting_approval'); i++) await decide()
    assert.deepEqual(
      jobs()
        .filter((j) => j.capabilityId === write)
        .map((j) => [j.status, j.attempts]),
      [['completed', 1]],
    )
    assert.equal(env.store.state.orders![0].status, '已退款')
  })

test('取消尾查不撤销已提交的退款，重启后重复和续办都仅引用回执', async (t) => {
  const { env, send, decide, jobs } = await scenario(t, 'RQ', 'R')
  await send('加急未发货才' + refund)
  await decide()
  await decide('cancel')
  await env.reopenWorkspace()
  for (const text of ['退款刚才那笔', refund, '继续' + refund, '未发货才' + refund])
    assert.match(await send(text), /已退款/)
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.status]),
    [
      [write, 'completed'],
      [read, 'cancelled'],
    ],
  )
})

test('无原申请的续办与原条件引用不能在新会话创建审批，补报单号也不授权', async (t) => {
  const { send, jobs, replay } = await scenario(t, 'QR', 'R')
  for (const text of [
    '继续刚才的退款',
    '继续退款',
    '请按照刚才的条件退款',
    '按原条件退款',
    '按之前说的条件退款',
  ]) {
    assert.equal(await send(text + ' ' + other), missingPriorRequest)
    await replay([])
  }
  await send(other)
  assert.ok(!jobs().some((j) => j.capabilityId === write))
  await send('如果没有发货才退款 ' + other)
  assert.equal(jobs().at(-1)!.input.shipping_status, 'not_shipped')
})

test('只查和空分支不会虚报到账或成功，旧模板同样按真实回执展示', async (t) => {
  const { send, decide, jobs } = await scenario(t, 'Q', '', '退款将在 3 个工作日内到账。')
  assert.equal(await send(refund), unverifiedOrderReply)
  assert.equal(jobs().length, 0)
  await send('加急' + refund)
  await decide()
  const [job] = jobs()
  assert.equal(job.capabilityId, read)
  for (const template of [
    '成功退款',
    '已为您撤单。',
    '地址改好了。',
    'Your money is on its way.',
    '退款已提交。{{result}}',
    '您的订单 {{orderId}} 已取消。',
  ]) {
    assert.match(toolAnswer({ ...job, template }), /当前状态为/)
    assert.equal(toolAnswer({ ...job, template }), toolAnswer({ ...job, template: undefined }))
  }
  assert.match(toolAnswer({ ...job, template: '已核对 {{result}}' }), /^已核对 订单/)
  assert.match(toolAnswer({ ...job, template: '为您查到的信息如下。{{result}}' }), /^为您查到的信息/)
})

test('批准成功不能被相反的写模板覆盖，保留中性提示', async (t) => {
  const { send, decide, jobs } = await scenario(t, 'QR', 'R', '退款失败，{{result}}')
  await send(refund)
  await decide()
  const [job] = jobs()
  assert.match(toolAnswer(job), /已退款/)
  assert.doesNotMatch(toolAnswer(job), /失败/)
  assert.match(
    toolAnswer({ ...job, template: '{{result}} 如退款未到账，请联系人工。' }),
    /已退款。 如退款未到账/,
  )
})

test('免手续费才退款保留为无法核实的条件，切换规则不能使它丢失，询问费用保持咨询', async (t) => {
  const { env, send, jobs, replay } = await scenario(t, 'QR', 'R')
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  await env.admin.call('/rules', {
    ...base,
    id: 'reimburse',
    type: 'order.payback',
    keywords: ['原路返款'],
    name: '原路返款',
  })
  await send('退款手续费是多少？')
  assert.ok(!jobs().some((j) => j.capabilityId === write))
  assert.match(await send('只有免手续费才退款 ' + other), /无法核实/)
  assert.match(await send('原路返款 ' + other), /条件/)
  await replay([])
  assert.ok(!jobs().some((j) => j.capabilityId === write))
})

test('撤销后咨询无条件退款不授权，明确新申请和完整单号才重新审批', async (t) => {
  const { send, jobs, env, replay } = await scenario(t, 'QR', 'R')
  await send('退款 ' + other)
  await send('仅限未发货')
  await send('查询订单 ' + other)
  await env.reopenWorkspace()
  for (const text of [
    '无条件退款 ' + other + '？',
    '无条件退款政策是什么',
    '无条件退款',
    ...['有没有手续费？', '需要什么条件？', '这是什么政策？', '是否支持？', '可以吗？'].map(
      (q) => '无条件退款 ' + other + '，' + q,
    ),
  ]) {
    await send(text)
    assert.deepEqual(
      jobs()
        .filter((j) => j.capabilityId === write)
        .map((j) => j.status),
      ['cancelled'],
    )
  }
  await send('无条件退款 ' + other)
  await replay([write])
  assert.deepEqual(
    jobs()
      .filter((j) => j.capabilityId === write)
      .map((j) => [j.status, j.input.shipping_status]),
    [
      ['cancelled', undefined],
      ['waiting_approval', undefined],
    ],
  )
})

test('已完成申请与插问订单不同，“刚才那笔”不把退款转给插问单', async (t) => {
  const { send, decide, jobs, replay } = await scenario(t, 'RQ', 'R')
  await send('加急未发货才' + refund)
  await decide()
  await decide('cancel')
  assert.match(await send('查订单 ' + other), /已发货/)
  assert.match(await send('退款刚才那笔'), /完整订单号/)
  assert.ok(!jobs().some((j) => j.capabilityId === write && j.input.orderId === other))
  await replay([])
})

test('续讲话题不构成业务条件，独立“的话”仍须核实', () => {
  assert.equal(orderCondition('你好，请接着讲之前的话题'), undefined)
  assert.equal(orderCondition('商品是蓝色的话再退款'), 'unsupported')
})
