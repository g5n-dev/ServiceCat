import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session, Task } from '../shared.ts'
import { requestLinks } from '../requestHistory.ts'
import { simulate } from '../server/explorationChecks.ts'
import { environment } from './httpFixture.ts'

const id = 'SC20260518'
type Damage = (session: Session, job: Task) => void
const damage: Record<string, Damage> = {
  原请求已删除: (s) => {
    s.messages.shift()
  },
  原请求被错误归为系统: (s) => {
    s.messages[0].role = 'system'
  },
  补单号前的规则已失效: (s) => {
    s.intents[0].ruleId = 'retired'
  },
  补号前已有另一个单号: (s) => {
    s.intents[0].entities.orderId = 'SC20260519'
  },
  前序是附和: (s) => {
    s.messages[0].caseInfo = { backchannel: true }
  },
  顺序失效: (s) => {
    s.messages.reverse()
  },
  消息标识重复: (s) => {
    s.messages.push({ ...s.messages[0] })
  },
  意图标识重复: (s) => {
    s.intents.push({ ...s.intents[0] })
  },
  循环引用: (s) => {
    s.intents[0].resumesId = s.intents[1].id
  },
  工作项业务错位: (_, job) => {
    job.input.intent = 'order.cancel'
  },
}

test('审批来源损坏时模拟和真实批准都拒绝，重启仍然零派发', async (t) => {
  const env = await environment(t)
  for (const [key, mutate] of Object.entries(damage)) {
    const { id: sessionId } = await env.guest.call('/sessions', {}, 201)
    const send = (text: string) => env.guest.call('/sessions/' + sessionId + '/messages', { text })
    await send('未发货才退款')
    await send(id)
    const session = env.store.getSession(sessionId)!
    const [job] = env.store.state.tasks
    const owner = session.intents[1]
    assert.equal(requestLinks(session, owner)?.length, 2)
    assert.equal(simulate(env.store.state, job).checks[0].status, 'pass')
    mutate(session, job)
    assert.equal(simulate(env.store.state, job).checks[0].status, 'blocked', key)
    // Identifiers that are storage keys cannot be serialized twice.
    if (!key.includes('重复')) await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const current = env.store.state.tasks.find((j) => j.id === job.id)!
    assert.deepEqual([current.status, current.attempts], ['failed', 0], key)
    assert.ok(
      !env.store.state.events.some((e) => e.taskId === job.id && e.type === 'execution.dispatched'),
      key,
    )
    assert.equal(env.store.state.orders![0].status, '未发货')
    // Restore only the deliberately malformed in-memory duplicate fixture.
    if (key === '消息标识重复')
      session.messages.splice(
        session.messages.findLastIndex((m) => m.id === session.messages[0].id),
        1,
      )
    if (key === '意图标识重复') session.intents.pop()
  }
})

test('历史审批须核对原话的授权含义，单号、补号和截短的正向分句不能代替申请', async (t) => {
  const env = await environment(t)
  const { id: enquiry } = await env.guest.call('/sessions', {}, 201)
  for (const text of ['怎样申请退款？', id]) {
    await env.guest.call('/sessions/' + enquiry + '/messages', { text })
  }
  assert.ok(!env.store.state.tasks.some((j) => j.capabilityId === 'order.refund'))
  for (const [text, split] of [
    ['What is the refund policy for order ' + id + '?', false],
    ['Is my refund approved for ' + id + '?', false],
    ['无条件退款 ' + id + '，有没有手续费？', false],
    ['退款 SC20260519', false],
    ['Can I get a refund?', true],
    ['Do not refund', true],
    ['退款进度', true],
    ['今天聊什么', true],
    ['怎样申请退款？', true],
  ] as const) {
    const { id: sessionId } = await env.guest.call('/sessions', {}, 201)
    const send = (value: string) => env.guest.call('/sessions/' + sessionId + '/messages', { text: value })
    await send(split ? '退款' : '退款 ' + id)
    if (split) await send(id)
    const [job] = env.store.state.tasks
    env.store.getSession(sessionId)!.messages[0].text = text
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const current = env.store.state.tasks.find((j) => j.id === job.id)!
    assert.deepEqual([current.status, current.attempts], ['failed', 0], text)
    assert.equal(env.store.state.orders![0].status, '未发货')
  }
})

test('同一客户明确申请且另问保修政策，重启检查仍允许独立审批', async (t) => {
  const env = await environment(t)
  const { id: sessionId } = await env.guest.call('/sessions', {}, 201)
  await env.guest.call('/sessions/' + sessionId + '/messages', { text: '退款 ' + id + '，查一下保修政策' })
  await env.reopenWorkspace()
  const job = env.store.state.tasks.find((j) => j.capabilityId === 'order.refund')!
  assert.equal(simulate(env.store.state, job).checks[0].status, 'pass')
  await env.admin.call('/tasks/' + job.id + '/approve', {})
  assert.equal(env.store.state.orders![0].status, '已退款')
  assert.equal(job.attempts, 1)
})
