import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { environment } from './httpFixture.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import type { planPreview } from '../server/intent.ts'

const first = 'SC20260518'
const second = 'SC20260519'
async function customOrders(t: TestContext) {
  const env = await environment(t)
  const base = env.store.state.rules.find((r) => r.type === 'order.refund')!
  const credit = {
    ...base,
    id: 'custom-return',
    type: 'returns.credit',
    keywords: ['办理返款'],
    name: '办理返款',
  }
  const adjustment = {
    ...base,
    id: 'price-adjustment',
    type: 'returns.adjustment',
    keywords: ['补差价'],
    name: '补差价',
  }
  await env.admin.call('/rules', credit)
  await env.admin.call('/rules', adjustment)
  async function start() {
    const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
    const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
    const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
    async function verify(text: string, expected: string[] = []) {
      const preview: ReturnType<typeof planPreview> = await env.admin.call('/preview', {
        agentId: 'mia',
        text,
      })
      assert.deepEqual(
        preview.traces.flatMap((trace) => trace.calls.map((c) => c.id)),
        expected,
        text,
      )
      await send(text)
      const message = env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!
      assert.equal(message.text, text)
      const origin = { kind: 'turn' as const, sessionId: id, messageId: message.id }
      const source = prepareEvaluations(env.store.state)({
        id: 'turn',
        agentId: 'mia',
        text,
        expected: 'unknown',
        origin,
      })
      assert.equal(source.contextError, undefined)
      assert.deepEqual(
        source.plan().flatMap((p) => p.calls.map((c) => c.id)),
        expected,
        text,
      )
      const { original, branch } = await env.admin.call('/evaluations/branch', {
        sessionId: id,
        messageId: message.id,
        inputs: [text],
        sandbox: { tools: {} },
      })
      for (const turn of [original, ...branch])
        assert.deepEqual(
          turn.jobs.map((j: { capabilityId: string }) => j.capabilityId),
          expected,
          text,
        )
    }
    return { send, jobs, verify, session: () => env.store.getSession(id)! }
  }
  return { env, credit, start }
}

test('退款别名按规则和订单撤回，保留同单别名、原生退款和同别名另一单', async (t) => {
  const { env, start } = await customOrders(t)
  for (const phrase of ['不要办理返款 ' + first, '不要办理返款，' + first, '不要，办理返款 ' + first]) {
    const { send, jobs, verify } = await start()
    const before = structuredClone(env.store.state.orders)
    for (const text of ['办理返款 ' + first, '办理返款 ' + second, '补差价 ' + first, '申请退款 ' + first])
      await send(text)
    assert.equal(jobs().length, 4)
    await env.reopenWorkspace()
    await verify(phrase)
    await verify(phrase)
    assert.deepEqual(
      jobs().map((j) => [j.input.text, j.status]),
      [
        ['申请退款 ' + first, 'waiting_approval'],
        ['补差价 ' + first, 'waiting_approval'],
        ['办理返款 ' + second, 'waiting_approval'],
        ['办理返款 ' + first, 'cancelled'],
      ],
    )
    const withdrawn = jobs().at(-1)!
    await env.admin.call('/tasks/' + withdrawn.id + '/approve', {}, 400)
    assert.equal(withdrawn.attempts, 0)
    assert.equal(
      env.store.state.events.filter((e) => e.taskId === withdrawn.id && e.type === 'execution.cancelled')
        .length,
      1,
    )
    assert.deepEqual(env.store.state.orders, before)
  }
})

test('无动词前缀的别名支持拒绝和改口，只送审明确替代分句', async (t) => {
  const { env, start } = await customOrders(t)
  const { send, jobs, verify } = await start()
  await send('补差价 ' + first)
  await verify('不要补差价 ' + first + '，办理返款 ' + second, ['order.refund'])
  assert.deepEqual(
    jobs().map((j) => [j.input.text, j.input.orderId, j.status]),
    [
      ['办理返款 ' + second, second, 'waiting_approval'],
      ['补差价 ' + first, first, 'cancelled'],
    ],
  )
  await env.admin.call('/tasks/' + jobs()[0].id + '/approve', {})
  assert.equal(jobs()[0].status, 'completed')
  assert.equal(env.store.state.orders?.find((o) => o.id === first)?.status, '未发货')
  assert.equal(env.store.state.orders?.find((o) => o.id === second)?.status, '已退款')
})

test('停用的别名仍可撤回原审批，不能新建或复活旧任务', async (t) => {
  const { env, credit, start } = await customOrders(t)
  const { send, jobs, verify } = await start()
  await send('办理返款 ' + first)
  await env.admin.call('/rules', { ...credit, enabled: false })
  await env.reopenWorkspace()
  await verify('不要办理返款 ' + first)
  await verify('办理返款 ' + second)
  assert.equal(jobs().length, 1)
  assert.equal(jobs()[0].status, 'cancelled')
  await env.admin.call('/tasks/' + jobs()[0].id + '/approve', {}, 400)
  assert.equal(jobs()[0].attempts, 0)
})

test('模糊单号和别单不撤回，省略号码只撤最近同别名请求', async (t) => {
  const { start } = await customOrders(t)
  const { send, jobs, verify } = await start()
  for (const text of ['办理返款 ' + first, '办理返款 ' + second, '补差价 ' + first]) await send(text)
  for (const phrase of ['不要办理返款 SC', '不要办理返款 ' + first + ' 9', '不要办理返款另一笔订单']) {
    await verify(phrase)
    assert.ok(jobs().every((j) => j.status === 'waiting_approval'))
  }
  await verify('不要办理返款')
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['waiting_approval', 'cancelled', 'waiting_approval'],
  )
})

test('语音否定与别名动作分段时先澄清，连用多个别名分别按其单号撤回', async (t) => {
  const { env, start } = await customOrders(t)
  const { send, jobs, verify, session } = await start()
  await send('Don’t.')
  await send('办理返款 ' + first)
  assert.deepEqual(jobs(), [])
  const s = session()
  const anchor = s.messages.findLast((m) => m.role === 'user')!
  const origin = { kind: 'turn' as const, sessionId: s.id, messageId: anchor.id }
  const plans = prepareEvaluations(env.store.state)({
    id: 'split',
    agentId: s.agentId,
    text: anchor.text,
    expected: 'unknown',
    origin,
  }).plan()
  assert.deepEqual(
    plans.flatMap((p) => p.calls),
    [],
  )
  await send('确认办理返款 ' + first)
  await send('办理返款 ' + second)
  await send('补差价 ' + second)
  await verify('不要办理返款 ' + first + ' 也不要补差价 ' + second)
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['cancelled', 'waiting_approval', 'cancelled'],
  )
})

test('旧版别名误派重启审批时复核完整原话和前序否定，零尝试零派发', async (t) => {
  const { env, start } = await customOrders(t)
  const orders = structuredClone(env.store.state.orders)
  for (const separate of [false, true]) {
    const { send, jobs, session } = await start()
    if (separate) await send('营业时间')
    await send('办理返款 ' + first)
    const [job] = jobs()
    assert.equal(job.status, 'waiting_approval')
    // Legacy task text contains just the affirmative phrase.
    const inputs = session().messages.filter((m) => m.role === 'user')
    inputs[0].text = separate ? 'Don’t.' : '不要办理返款 ' + first
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    assert.equal(jobs()[0].status, 'failed')
    assert.equal(jobs()[0].attempts, 0)
    assert.ok(!env.store.state.events.some((e) => e.type === 'execution.dispatched' && e.taskId === job.id))
    assert.deepEqual(env.store.state.orders, orders)
  }
})

test('明确定义的否定标签保留识别结果，同时撤回短关键词绑定的审批', async (t) => {
  const { env, credit, start } = await customOrders(t)
  const tag = {
    ...credit,
    id: 'decline',
    type: 'returns.decline',
    capabilityId: '',
    keywords: ['不要办理返款'],
  }
  await env.admin.call('/rules', tag)
  const { send, jobs } = await start()
  await send('办理返款 ' + first)
  assert.equal(jobs()[0].status, 'waiting_approval')
  const text = tag.keywords[0]
  const preview = await env.admin.call('/preview', { agentId: 'mia', text })
  assert.deepEqual(
    preview.intents.map((i: { type: string }) => i.type),
    [tag.type],
  )
  assert.deepEqual(preview.traces[0].calls, [])
  await send(text)
  assert.equal(jobs().length, 1)
  assert.equal(jobs()[0].status, 'cancelled')
  assert.equal(jobs()[0].attempts, 0)
})
