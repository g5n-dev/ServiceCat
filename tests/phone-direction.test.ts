import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Session, State } from '../shared.ts'
import { phoneExit, SpeechGate, defaultInterruption } from '../speech.ts'
import { buildTurns } from '../turns.ts'
import { credential, environment } from './httpFixture.ts'

const phone = { agentId: 'mia', channel: 'phone' }
const outbound = { direction: 'outbound', purpose: '订单回访', contactId: 'DEMO-001' }
const dial = { ...phone, phone: outbound }
const order = { text: '取消订单 SC20260518' }
const answer = { action: 'answer' }

test('新旧呼入均直接接听，客户先说，不额外生成开场或虚构轮次', async (t) => {
  const { admin } = await environment(t)
  for (const data of [phone, { ...phone, phone: { direction: 'inbound' } }]) {
    const session: Session = await admin.call('/sessions', data, 201)
    assert.equal(session.phone?.direction, 'inbound')
    assert.equal(session.phone.phase, 'connected')
    assert.ok(session.phone.connectedAt)
    assert.deepEqual(session.messages, [])
    const path = '/sessions/' + session.id
    await admin.call(path + '/call', answer, 400)
    await admin.call(path + '/messages', { text: '查订单 SC20260518' })
  }
  const state: State = await admin.call('/state')
  assert.equal(buildTurns(state).length, 2)
  assert.equal(state.tasks.length, 2)
  for (const s of state.sessions) {
    assert.deepEqual(
      s.messages.map((m) => m.role),
      ['user', 'assistant'],
    )
    assert.match(s.messages[1].text, /SC20260518/)
  }
})

test('外呼仅由运营和管理员创建，访客和坐席不能代答，配置不能混入其他渠道', async (t) => {
  const { admin, guest, account } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  await guest.call('/sessions', dial, 400)
  await agent.call('/sessions', dial, 403)
  await admin.call('/sessions', { ...dial, channel: 'voice' }, 400)
  for (const invalid of [
    { ...outbound, purpose: ' ' },
    { ...outbound, contactId: '' },
    { ...outbound, contactId: 'DEMO 001' },
    { ...outbound, contactId: 'x'.repeat(41) },
    { ...outbound, phase: 'connected' },
    { direction: 'unknown' },
  ])
    await admin.call('/sessions', { ...phone, phone: invalid }, 400)
  const { id } = await operator.call('/sessions', dial, 201)
  const path = '/sessions/' + id
  for (const client of [guest, agent]) await client.call(path + '/call', answer, 403)
  assert.deepEqual((await guest.call('/state')).sessions, [])
  const desk: State = await agent.call('/state')
  assert.deepEqual(desk.sessions[0].phone, { direction: 'outbound', phase: 'ringing' })
  const state: State = await admin.call('/state')
  assert.equal(state.sessions.length, 1)
  assert.equal(state.sessions[0].phone?.phase, 'ringing')
  await operator.call(path + '/call', answer)
  assert.equal((await admin.call('/state')).sessions[0].phone.phase, 'confirming')
})

test('外呼振铃时不能输入、接管或处理业务，接通重试与重开后只保留一个开场', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const request = { ...dial, clientSessionId: randomUUID() }
  const session: Session = await admin.call('/sessions', request, 201)
  assert.equal(session.phone?.direction, 'outbound')
  assert.equal(session.phone.phase, 'ringing')
  assert.equal(session.phone.connectedAt, undefined)
  assert.deepEqual(session.messages, [])
  const path = '/sessions/' + session.id
  await admin.call(path + '/messages', order, 400)
  await admin.call(path + '/partial', order, 400)
  await admin.call(path + '/speech', { ...order, partial: false }, 400)
  for (const action of ['takeover', 'resume', 'pause']) await admin.call(path + '/' + action, {}, 400)
  await admin.call('/sessions', dial, 400)
  for (const changed of [
    { direction: 'inbound' },
    { ...outbound, purpose: '物流核实' },
    { ...outbound, contactId: 'DEMO-002' },
  ])
    await admin.call('/sessions', { ...request, phone: changed }, 409)
  await admin.call(path + '/call', answer)
  const accepted: Session = await admin.call('/sessions', request, 201)
  assert.equal(accepted.id, session.id)
  assert.equal(accepted.phone?.phase, 'confirming')
  assert.ok(accepted.phone.connectedAt)
  assert.equal(accepted.messages.length, 1)
  assert.equal(accepted.messages[0].role, 'assistant')
  assert.match(accepted.messages[0].text, /订单回访/)
  assert.equal(accepted.messages[0].turnId, undefined)
  await reopenWorkspace()
  await admin.call(path + '/call', answer)
  await admin.call(path + '/call', { action: 'reject' }, 400)
  const state: State = await admin.call('/state')
  assert.deepEqual(state.sessions, [accepted])
  assert.equal(state.events.filter((e) => e.type === 'phone.answered').length, 1)
  assert.deepEqual(buildTurns(state), [])
  assert.deepEqual(state.tasks, [])
})

test('同意前业务指令不建任务，同意后打断、挂断、重开和消息重试都不重办或撤回原审批', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { id } = await admin.call('/sessions', dial, 201)
  const path = '/sessions/' + id
  await admin.call(path + '/call', answer)
  for (const action of ['takeover', 'resume', 'pause']) await admin.call(path + '/' + action, {}, 400)
  for (const text of ['可以', '不要再给我打电话', order.text]) await admin.call(path + '/partial', { text })
  const preview: State = await admin.call('/state')
  assert.equal(preview.sessions[0].phone?.phase, 'confirming')
  assert.equal(preview.sessions[0].messages.length, 1)
  assert.deepEqual(preview.sessions[0].intents, [])
  const premature = { ...order, clientMessageId: randomUUID() }
  await admin.call(path + '/messages', premature)
  const before: State = await admin.call('/state')
  assert.equal(before.sessions[0].phone?.phase, 'confirming')
  assert.equal(before.sessions[0].phone.confirmedAt, undefined)
  assert.deepEqual(before.tasks, [])
  assert.ok(before.events.every((e) => e.type !== 'model.started'))
  const consent = { text: '可以', clientMessageId: randomUUID() }
  await admin.call(path + '/messages', consent)
  await admin.call(path + '/messages', consent)
  await admin.call(path + '/messages', premature)
  const ready: State = await admin.call('/state')
  assert.equal(ready.sessions[0].phone?.phase, 'connected')
  assert.ok(ready.sessions[0].phone.confirmedAt)
  assert.deepEqual(ready.tasks, [])
  const request = { ...order, clientMessageId: randomUUID() }
  await admin.call(path + '/messages', request)
  await admin.call(path + '/interrupt', {})
  await admin.call(path + '/end', {})
  await reopenWorkspace()
  await admin.call(path + '/messages', request)
  const final: State = await admin.call('/state')
  assert.equal(final.sessions[0].status, 'ended')
  assert.equal(final.sessions[0].phone?.outcome, 'completed')
  assert.equal(final.events.filter((e) => e.type === 'phone.confirmed').length, 1)
  assert.equal(final.tasks.length, 1)
  assert.equal(final.tasks[0].status, 'waiting_approval')
  assert.equal(final.tasks[0].attempts, 0)
})

test('拒接、未接听、主叫取消各自留痕，均无接通时间、消息、轮次或业务操作', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  for (const [action, outcome] of [
    ['reject', 'rejected'],
    ['no_answer', 'no_answer'],
    ['end', 'cancelled'],
  ]) {
    const { id } = await admin.call('/sessions', dial, 201)
    const path = '/sessions/' + id
    if (action === 'end') await admin.call(path + '/end', {})
    else {
      await admin.call(path + '/call', { action })
      await admin.call(path + '/call', { action })
    }
    await admin.call(path + '/call', answer, 400)
    const state: State = await admin.call('/state')
    const ended = state.sessions.find((s) => s.id === id)!
    assert.equal(ended.status, 'ended')
    assert.equal(ended.phone?.phase, 'ended')
    assert.equal(ended.phone.outcome, outcome)
    assert.ok(ended.phone.endedAt)
    assert.equal(ended.phone.connectedAt, undefined)
    assert.deepEqual(ended.messages, [])
  }
  await reopenWorkspace()
  const state: State = await admin.call('/state')
  assert.equal(state.sessions.length, 3)
  assert.equal(state.events.filter((e) => e.type === 'phone.ended').length, 3)
  assert.deepEqual(buildTurns(state), [])
  assert.deepEqual(state.tasks, [])
})

test('暂时不便只结束当次，退订重开后仍阻止同租户同联系人外呼，其他租户及呼入独立', async (t) => {
  const { admin, browser, reopenWorkspace } = await environment(t)
  const call = async (text: string) => {
    const { id } = await admin.call('/sessions', dial, 201)
    const path = '/sessions/' + id
    await admin.call(path + '/call', answer)
    const data = { text, clientMessageId: randomUUID() }
    await admin.call(path + '/messages', data)
    await admin.call(path + '/messages', data)
    const state: State = await admin.call('/state')
    const session = state.sessions.find((s) => s.id === id)!
    assert.equal(session.status, 'ended')
    assert.equal(session.messages.filter((m) => m.role === 'user').length, 1)
    return session.phone?.outcome
  }
  assert.equal(await call('现在不方便'), 'declined')
  assert.equal(await call('不要再给我打电话'), 'opted_out')
  await reopenWorkspace()
  await admin.call(
    '/sessions',
    { ...dial, phone: { ...outbound, contactId: ' demo-001 ', purpose: '改用另一话术' } },
    400,
  )
  await admin.call('/sessions', { ...dial, phone: { ...outbound, contactId: 'DEMO-002' } }, 201)
  await admin.call('/sessions', phone, 201)
  const state: State = await admin.call('/state')
  assert.equal(state.sessions.length, 4)
  assert.deepEqual(state.tasks, [])
  const password = credential()
  await admin.call('/tenants', { name: '回访隔离', slug: 'phone-test', password }, 201)
  const other = browser(false, 'phone-test')
  await other.call('/auth/login', { name: 'admin', password })
  await other.call('/sessions', dial, 201)
})

test('接管后仍按发言身份处理退订，工作人员复述不触发，客户主动退订才结束', async (t) => {
  const { admin, account } = await environment(t)
  const agent = await account('agent')
  const { id } = await admin.call('/sessions', dial, 201)
  const path = '/sessions/' + id
  await admin.call(path + '/call', answer)
  await admin.call(path + '/messages', { text: '可以' })
  await agent.call(path + '/takeover', {})
  const text = '不要再给我打电话'
  await agent.call(path + '/messages', { text })
  const current: State = await admin.call('/state')
  assert.equal(current.sessions[0].status, 'human')
  assert.equal(current.sessions[0].messages.at(-1)?.role, 'operator')
  await admin.call(path + '/messages', { text, role: 'user' })
  const ended: State = await admin.call('/state')
  assert.equal(ended.sessions[0].phone?.outcome, 'opted_out')
  assert.equal(ended.sessions[0].status, 'ended')
  await admin.call('/sessions', dial, 400)
})

test('接通事件写入失败时开场和通话状态一起回滚，重试一次即接通', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const original = await admin.call('/sessions', dial, 201)
  const path = '/sessions/' + original.id + '/call'
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  db.exec(`CREATE TRIGGER reject_answer BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='phone.answered'
    BEGIN SELECT RAISE(ABORT,'test_rejected'); END`)
  try {
    await admin.call(path, answer, 400)
    assert.deepEqual((await admin.call('/state')).sessions, [original])
  } finally {
    db.exec('DROP TRIGGER reject_answer')
    db.close()
  }
  await reopenWorkspace()
  assert.deepEqual((await admin.call('/state')).sessions, [original])
  await admin.call(path, answer)
  const state: State = await admin.call('/state')
  assert.equal(state.sessions[0].phone?.phase, 'confirming')
  assert.equal(state.sessions[0].messages.length, 1)
  assert.equal(state.events.filter((e) => e.type === 'phone.answered').length, 1)
})

test('外呼复句中明确退订优先，临时拒接不误设永久，普通业务不被截断', () => {
  for (const phase of ['confirming', 'connected']) {
    const call = { direction: 'outbound' as const, phase }
    for (const value of ['现在不方便，以后别打了。', '不用了！请不要再来电', '以后不要再给我打电话', '退订'])
      assert.equal(phoneExit(call, value), 'opted_out')
    for (const value of ['现在不方便', '别打了', '今天没空']) assert.equal(phoneExit(call, value), 'declined')
    for (const value of ['怎么退订', '不要退订', '取消订阅', '别打了我的订单怎么办'])
      assert.equal(phoneExit(call, value), undefined)
  }
  assert.equal(phoneExit({ direction: 'inbound', phase: 'connected' }, '退订'), undefined)
})

test('浏览器跨阶段切换底噪上限，完整保留已起话片段，未起话的候选重新计时', () => {
  const quiet = { ...defaultInterruption, noiseMultiplier: 8, noiseCeiling: 0.014 }
  const gate = new SpeechGate({ ...quiet, noiseCeiling: 0.09 })
  assert.equal(gate.threshold, 0.024)
  assert.equal(gate.sample(0.03, 20), undefined)
  gate.configure(quiet)
  assert.equal(gate.threshold, 0.014)
  assert.equal(gate.sample(0.02, 40), undefined)
  assert.equal(gate.sample(0.02, 60), undefined)
  assert.equal(gate.sample(0.02, 80), 'start')
  gate.configure({ ...quiet, threshold: 0.05 })
  assert.equal(gate.threshold, 0.05)
  assert.equal(gate.sample(0, 540), undefined)
  assert.equal(gate.sample(0, 560), 'submit')
})
