import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison } from '../quality.ts'
import { environment } from './httpFixture.ts'

test('策略对比的可提前查询与语音预览一致，等待中的回执查询不计为普通查单', async (t) => {
  const { admin, guest, store } = await environment(t)
  const state = store.state
  const flow = structuredClone(state.flows[0])
  flow.nodes.push({ id: 'hold', type: 'wait', value: '100', label: '稍后查询', x: 410, y: 250 })
  flow.edges.find((e) => e.id === 'e3')!.target = 'hold'
  flow.edges.push({ id: 'held', source: 'hold', target: 'call' })
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], flowId: flow.id })
  const orderId = 'SC20260519'
  const items = ['查订单 ', '退款进度 ', '改址进度 ', '取消订单处理了吗？ ', '查物流 ']
  state.evaluations = items.map((text, i) => ({
    id: 'predict-' + i,
    agentId: 'mia',
    text: text + orderId,
    expected: i === 4 ? 'logistics.query' : 'order.query',
  }))
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const previews = []
  for (const item of state.evaluations) {
    const { intent } = await admin.call('/sessions/' + id + '/partial', { text: item.text })
    assert.equal(intent.type, item.expected)
    previews.push(intent.preview?.orderId)
  }
  assert.deepEqual(previews, [orderId, undefined, undefined, undefined, orderId])
  const report: Comparison = await admin.call('/quality/compare', {
    policy: { ...state.policy, allowPredict: false },
  })
  assert.equal(report.total, items.length)
  assert.equal(report.live.calls, items.length)
  assert.equal(report.live.predictions, previews.filter(Boolean).length)
  assert.equal(report.next.predictions, 0)
  assert.deepEqual(state.tasks, [])
})

const a = 'SC20260518',
  b = 'SC20260519'
const ask = '先等等，之前那笔还算吗？'

test('问原申请还有效吗，按完整原话选择查询审批路径，重启后只放行读取，不改变申请', async (t) => {
  const { admin, guest, store, reopenWorkspace } = await environment(t)
  const state = store.state
  const flow = structuredClone(state.flows[0])
  flow.nodes.find((n) => n.type === 'condition')!.value = 'text=之前那笔'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], flowId: flow.id })
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('申请退款 ' + a)
  await send('营业时间')
  await send(ask)
  const { tasks } = state
  const read = tasks.find((t) => t.capabilityId === 'order.query')!
  const owner = tasks.find((t) => t.capabilityId === 'order.refund')!
  assert.deepEqual(
    [read.status, read.input.orderId, read.input.text, owner.status],
    ['waiting_approval', a, ask, 'waiting_approval'],
  )
  const session = store.getSession(id)!
  const original = session.messages.findLast((m) => m.role === 'user')!
  assert.equal(session.intents.at(-1)?.inquiryIntentId, undefined)
  assert.match(session.messages.at(-1)!.text, /未撤回.*[\s\S]*订单查询.*审批/)
  const report = await admin.call('/evaluations/branch', {
    sessionId: id,
    messageId: original.id,
    inputs: [ask],
    sandbox: { tools: {} },
  })
  assert.deepEqual(report.original, report.branch[0])
  assert.deepEqual(report.original.jobs, [{ capabilityId: 'order.query', status: 'waiting_approval' }])
  await reopenWorkspace()
  await admin.call('/tasks/' + read.id + '/approve', {})
  const after = await admin.call('/state')
  const resumed = after.sessions.find((s: { id: string }) => s.id === id)
  assert.equal(resumed.intents.at(-1).inquiryIntentId, owner.intentId)
  assert.match(resumed.messages.at(-1).text, /SC20260518.*退款.*审批/)
  assert.equal(resumed.messages.at(-1).card, undefined)
  assert.equal(after.tasks.find((j: { id: string }) => j.id === owner.id).attempts, 0)
  assert.equal(after.tasks.find((j: { id: string }) => j.id === owner.id).status, 'waiting_approval')
  assert.deepEqual(after.orders, state.orders)
})

test('双单结果重述后只重查选中回执，不能借用未完成写入、旧授权或生成物流卡', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  const askBoth = '查订单 ' + a + ' 的物流，另外 ' + b + ' 的退款审批到哪步了？'
  for (const cue of ['再说一遍', 'repeat that', '继续']) {
    const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
    const session = () => env.store.getSession(id)!
    const ask = async (text: string) => {
      await guest.call('/sessions/' + id + '/messages', { text })
      return session().messages.at(-1)!.text
    }
    await ask('申请退款')
    const combined = await ask(askBoth)
    assert.match(combined, /未发货/)
    assert.match(combined, /没有找到订单 SC20260519/)
    assert.match(await ask(cue), /多项结果/)
    await env.reopenWorkspace()
    if (cue === '再说一遍') assert.match(await ask('营业时间'), /工作时间/)
    if (cue === 'repeat that') assert.match(await ask('第一笔'), /完整订单号/)
    assert.match(await ask('SC2026'), /完整订单号/)
    assert.match(await ask('SC20260520'), /完整订单号/)
    const jobs = structuredClone(env.store.state.tasks)
    const preview = await admin.call('/sessions/' + id + '/partial', { text: b })
    assert.equal(preview.intent?.preview, undefined)
    if (cue === '继续') {
      const agent = env.store.state.agents[0]
      await admin.call('/agents', {
        ...agent,
        capabilityIds: agent.capabilityIds.filter((c) => c !== 'order.query'),
      })
      assert.match(await ask(b), /无法查询/)
      assert.equal(session().intents.at(-1)?.inquiryResult, 'unavailable')
    } else {
      assert.match(await ask(b), /没有找到订单 SC20260519 的退款记录/)
      assert.equal(session().messages.at(-1)?.card, undefined)
      const source = session().messages.findLast((m) => m.role === 'user')!
      const report = await admin.call('/evaluations/branch', {
        sessionId: id,
        messageId: source.id,
        inputs: [b],
        sandbox: { tools: {} },
      })
      assert.deepEqual(report.original, report.branch[0])
      assert.equal(report.original.intents[0].inquiryFor, 'order.refund')
      assert.equal(report.original.intents[0].orderId, b)
      assert.deepEqual(report.original.jobs, [])
    }
    assert.deepEqual(env.store.state.tasks, jobs)
  }
})

test('多项查询的来源引用残缺或越界时保留澄清，不能选择错误的申请', async (t) => {
  const { guest, store } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send(a + ' 退款处理了吗？另外 ' + b + ' 退款处理了吗？')
  await send('再说一遍')
  const s = store.getSession(id)!
  const ref = s.messages.findLast((m) => m.role === 'user')!.caseInfo!.orderClarification!
  for (const ids of [
    [s.intents[0].id],
    [s.intents[0].id, 'missing'],
    [s.intents[0].id, s.intents[0].id],
    [],
  ]) {
    s.messages.findLast((m) => m.role === 'user')!.caseInfo!.orderClarification = { ...ref, intentIds: ids }
    await send(a)
    assert.match(s.messages.at(-1)!.text, /一起说明/)
    assert.deepEqual(store.state.tasks, [])
  }
  await send('查物流 ' + a)
  assert.match(s.messages.at(-1)!.text, /未发货/)
  assert.equal(store.state.tasks.length, 1)
  assert.equal(store.state.tasks[0].capabilityId, 'logistics.query')
})
