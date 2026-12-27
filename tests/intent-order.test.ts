import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from './httpFixture.ts'
import type { IntentRule, State } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'

const draft = (base: IntentRule[]) => ({
  base,
  agentId: 'mia',
  text: '帮我查询昨天的订单，没发货就取消，另外营业时间',
  rules: base.map(({ id, priority }) => ({
    id,
    priority: id === 'order.query' ? 70 : priority,
    parentId: id === 'order.cancel' ? 'order.query' : undefined,
  })),
})

test('优先级预览、原子发布、并发保护、父级删除与循环校验、回滚和员工权限', async (t) => {
  const { admin, account, guest, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  const state = async (): Promise<State> => operator.call('/state')
  const original = await state()
  const body = draft(original.rules)
  const path = '/rules/priority/'
  await agent.call(path + 'preview', body, 403)
  await guest.call(path + 'apply', body, 403)
  const preview = await operator.call(path + 'preview', body)
  assert.deepEqual(
    preview.intents.map((i: any) => [i.type, i.rank, i.priority]),
    [
      ['order.query', 1, 70],
      ['order.cancel', 2, 80],
      ['knowledge.query', 3, 30],
    ],
  )
  assert.equal(preview.intents[1].parentIntentId, preview.intents[0].id)
  assert.deepEqual((await state()).rules, original.rules)
  assert.equal((await state()).tasks.length, 0)
  const invalid = structuredClone(body)
  const root = invalid.rules.find((r) => r.id === 'order.query')!
  root.parentId = 'order.cancel'
  await operator.call(path + 'apply', invalid, 400)
  root.parentId = 'unknown'
  await operator.call(path + 'preview', invalid, 400)
  root.parentId = undefined
  root.priority = 1001
  await operator.call(path + 'apply', invalid, 400)
  await operator.call(path + 'apply', { ...body, rules: body.rules.slice(1) }, 400)
  await operator.call(path + 'apply', body)
  await operator.call(path + 'apply', body, 409)
  await operator.call('/rules/order.query', undefined, 400, 'DELETE')
  await reopenWorkspace()
  const saved = await state()
  assert.equal(saved.rules.find((r) => r.id === 'order.cancel')!.parentId, 'order.query')
  assert.deepEqual(saved.versions[0].rules, original.rules)
  await admin.call('/versions/' + saved.versions[0].id + '/rollback', {})
  assert.deepEqual((await state()).rules, original.rules)
})

test('临时语音转正式多意图，父任务 ID 能解析，知识和订单各有结果、审批独立', async (t) => {
  const { admin } = await environment(t)
  const state = async (): Promise<State> => admin.call('/state')
  const body = draft((await state()).rules)
  await admin.call('/rules/priority/apply', body)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id
  await admin.call(path + '/partial', { text: '帮我查询昨天的订单' })
  await admin.call(path + '/messages', { text: body.text })
  const [turn] = buildTurns(await state())
  assert.equal(turn.intents.length, 3)
  const [a, b] = turn.intents
  assert.equal(a.revision, 2)
  assert.equal(b.parentIntentId, a.id)
  assert.equal(
    turn.jobs.find((j) => j.intentId === b.id)?.dependsOn,
    turn.jobs.find((j) => j.intentId === a.id)?.id,
  )
  assert.equal(turn.jobs.find((j) => j.intentId === b.id)?.status, 'waiting_approval')
  const reply = turn.responses[0].text
  assert.match(reply, /未发货/)
  assert.match(reply, /审批/)
  assert.match(reply, /9:00/)
  assert.equal(
    turn.events.filter((e) => e.type === 'intent.recognized' && typeof e.data.rank === 'number').length,
    3,
  )
})
test('恢复跨轮待办，插问知识后重启仍能按原意补单，不误用新查询的订单号', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  const ask = async (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await ask('帮我改地址')
  await ask('查一下订单 SC20260519')
  await ask('营业时间')
  await reopenWorkspace()
  await ask('SC20260518')
  await ask('查物流')
  await ask('上海市浦东新区测试路1号')
  const state: State = await admin.call('/state')
  const turns = buildTurns(state).reverse()
  assert.equal(turns[1].intents[0].interruptedId, turns[0].intents[0].id)
  assert.equal(turns[1].jobs[0].capabilityId, 'order.query')
  assert.equal(turns[3].intents[0].resumesId, turns[0].intents[0].id)
  assert.equal(turns[5].intents[0].resumesId, turns[3].intents[0].id)
  assert.equal(turns[5].jobs[0].input.orderId, 'SC20260518')
  assert.equal(turns[5].jobs[0].status, 'waiting_approval')
  assert.equal(state.tasks.filter((j) => j.capabilityId === 'order.address').length, 1)
  assert.ok(!JSON.stringify(await guest.call('/state')).includes('resumesId'))
})
test('查单和退款政策混说不发起退款，多笔查询分单、多个写入先澄清', () => {
  const state = seed(false)
  const plan = (text: string) => planTurn(state, 'mia', text)
  const mixed = plan('查询订单 SC20260519，另外退款需要什么材料？')
  assert.deepEqual(
    mixed.flatMap((p) => p.calls.map((c) => c.id)),
    ['knowledge.query', 'order.query'],
  )
  assert.equal(mixed[0].inputText, '退款需要什么材料')
  assert.equal(mixed[1].inputText, '查询订单 SC20260519')
  const multi = plan('查订单 SC20260518，再查物流 SC20260519')
  assert.deepEqual(
    multi.map((p) => [p.intent.type, p.intent.entities.orderId]),
    [
      ['logistics.query', 'SC20260519'],
      ['order.query', 'SC20260518'],
    ],
  )
  for (const text of [
    '帮我取消并退款 SC20260518',
    '取消订单 SC20260518，退款 SC20260519',
    '请取消 SC20260518 和 SC20260519',
  ]) {
    assert.ok(plan(text).every((p) => !p.calls.length && p.intent.status === 'missing'))
  }
})
test('嵌套意图补一次单号后恢复父子，单独命中子不伪造父，父被策略拒绝不创建子任务', async (t) => {
  const { admin, guest } = await environment(t)
  const initial: State = await admin.call('/state')
  await admin.call('/rules/priority/apply', draft(initial.rules))
  const { id } = await guest.call('/sessions', {}, 201)
  const ask = async (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await ask('查订单，没发货就取消')
  await ask('营业时间')
  await ask('订单号是 SC20260518')
  const state: State = await admin.call('/state')
  const [last, , first] = buildTurns(state)
  assert.deepEqual(
    first.intents.map((i) => i.type),
    ['order.query', 'order.cancel'],
  )
  assert.equal(first.jobs.length, 0)
  assert.deepEqual(
    last.intents.map((i) => i.resumesId),
    first.intents.map((i) => i.id),
  )
  assert.equal(last.jobs.length, 2)
  assert.equal(last.intents[1].parentIntentId, last.intents[0].id)
  assert.equal(planTurn(state, 'mia', '请取消订单 SC20260519').length, 1)
  state.agents[0].capabilityIds = state.agents[0].capabilityIds.filter((id) => id !== 'order.query')
  const blocked = planTurn(state, 'mia', '请查订单 SC20260519，没发货就取消')
  assert.ok(blocked.every((p) => !p.calls.length && p.intent.status === 'blocked'))
})

test('从多意图轮次收录及转为正式回归，首项相同但次序变化或遗漏也判失败', async (t) => {
  const { admin, guest } = await environment(t)
  const get = async (): Promise<State> => admin.call('/state')
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查昨天订单，没发货就取消，另外营业时间' })
  const initial = await get()
  const expected = 'order.cancel → knowledge.query → order.query'
  let bad = await admin.call(
    '/badcases',
    {
      sessionId: id,
      messageId: initial.sessions[0].messages[0].id,
      expected,
      cause: 'intent',
      owner: '测试',
      status: 'open',
      outcome: '',
      notes: '',
    },
    201,
  )
  assert.equal(bad.observed, expected)
  const retest = () => admin.call('/badcases/' + bad.id + '/retest', { updatedAt: bad.updatedAt })
  bad = await retest()
  assert.equal(bad.passed, true)
  bad = await admin.call('/badcases/' + bad.id + '/promote', { updatedAt: bad.updatedAt })
  await admin.call('/rules', { ...initial.rules.find((r) => r.type === 'order.query'), priority: 75 })
  bad = await retest()
  assert.equal(bad.passed, false)
  assert.equal(bad.actual, 'order.cancel → order.query → knowledge.query')
  const cases = await admin.call('/evaluations/run', {})
  assert.equal(cases.find((e: { id: string }) => e.id === 'bc-' + bad.id).passed, false)
  await admin.call('/rules', { ...initial.rules.find((r) => r.type === 'knowledge.query'), enabled: false })
  const comparison = await admin.call('/quality/compare', { policy: initial.policy })
  assert.equal(comparison.total, initial.evaluations.length + 1)
  const row = comparison.rows.find((r: { id: string }) => r.id === bad.id)
  assert.equal(row.candidate.actual, 'order.cancel → order.query')
  assert.equal(row.candidate.passed, false)
  assert.equal((await get()).tasks.length, initial.tasks.length)
})
test('多个变更请求补单号后仍要客户明确选择，余项不再被后续单号意外唤醒', async (t) => {
  const { admin, guest } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('帮我取消订单并退款')
  await send('SC20260518')
  assert.equal((await admin.call('/state')).tasks.length, 0)
  await send('就办退款')
  await send('SC20260519')
  const state: State = await admin.call('/state')
  assert.deepEqual(
    state.tasks.map((t) => t.capabilityId),
    ['order.query', 'order.refund'],
  )
  assert.equal(state.tasks[1].status, 'waiting_approval')
  assert.equal(state.tasks[1].input.orderId, 'SC20260518')
})
