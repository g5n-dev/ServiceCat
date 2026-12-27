import assert from 'node:assert/strict'
import { test } from 'node:test'
import { choiceStream } from '../server/choiceStream.ts'
import { projectStaffTasks } from '../server/access.ts'
import { seed } from '../server/seed.ts'
import type { Session, Task } from '../shared.ts'
import type { Changes } from '../server/store.ts'
import { fixture, orderId as a, other as b } from './connectorFixture.ts'

function model(indexed = true) {
  const state = seed(false)
  const session: Session = {
    id: 'active',
    agentId: 'mia',
    name: '',
    channel: 'voice',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 0,
    updatedAt: 0,
  }
  state.sessions = [session]
  state.tasks = []
  function say(text: string) {
    const n = session.messages.length
    session.messages.push({ id: 'm' + n, role: 'user', text, createdAt: n })
    return session.messages[n]
  }
  for (const orderId of [a, b]) {
    const m = say('退款 ' + orderId)
    session.intents.push({
      id: orderId,
      type: 'order.refund',
      risk: 'high',
      status: 'waiting_approval',
      entities: { orderId },
      revision: 1,
      confidence: 1,
      createdAt: 0,
      messageId: m.id,
    })
    state.tasks.push({
      id: 'task-' + orderId,
      sessionId: session.id,
      intentId: orderId,
      capabilityId: 'order.refund',
      orderOperation: 'order.refund',
      input: { orderId },
      status: 'waiting_approval',
      attempts: 0,
      createdAt: 0,
      updatedAt: 0,
    })
  }
  const jobs = new Map(state.tasks.map((t) => [t.id, t]))
  const stream = choiceStream({
    getSession: (id) => state.sessions.find((s) => s.id === id),
    getTask: indexed ? (id) => jobs.get(id) : undefined,
  })
  const patch = (tasks: Task[] = [], sessions = [session]): Changes => ({
    sessions,
    tasks,
    config: false,
    events: [],
    reset: false,
  })
  function ask(ids = [a, b], legacy = false) {
    const m = say('撤回上一笔退款')
    m.caseInfo = {
      orderClarification: { kind: 'withdraw', intentIds: ids, sourceId: legacy ? undefined : m.id },
    }
    return m
  }
  return { state, session, say, ask, stream, patch, jobs }
}

test('同批开启又关闭仍使旧审批窗口失效，重连不吞旧连接增量，显式任务变化总是发送', () => {
  for (const indexed of [true, false]) {
    const { state, stream, patch, ask, say, session } = model(indexed)
    const [first] = state.tasks
    const initial = stream()(state)
    assert.equal(initial.length, 2)
    ask()
    assert.equal(stream(true)(state).filter((t) => t.withdrawalChoice).length, 2)
    const frame = stream()
    const opened = frame(state, patch())
    assert.deepEqual(opened, projectStaffTasks(state))
    assert.equal(frame(state, patch()), opened)
    assert.deepEqual(stream()(state, patch()), [])
    first.status = 'paused'
    const update = stream()(state, patch([first], []))
    assert.deepEqual(update, [projectStaffTasks(state)[0]])
    first.status = 'waiting_approval'
    say('不撤了')
    const question = ask()
    say('我改主意了')
    const closed = stream()(state, patch([first]))
    assert.equal(closed.length, 2)
    assert.ok(
      closed.every((t) => t.withdrawalChoiceVersion === 'closed:' + question.id && !t.withdrawalChoice),
    )
    say('你们什么时候营业')
    assert.deepEqual(stream()(state, patch()), [])
    ask([b])
    assert.deepEqual(
      stream()(state, patch()).map((t) => t.intentId),
      [b],
    )
    session.messages.length = 2
    assert.deepEqual(stream()(state, patch()), projectStaffTasks(state))
    // A full reset is a fresh snapshot, even if the previous journal was longer.
    ask([a])
    assert.deepEqual(stream()(state), projectStaffTasks(state))
    assert.deepEqual(stream()(state, patch()), [])
  }
})

test('历史遗漏的指认与费用授权各自重算，不把插问当成撤回，不重发未变更兄弟任务', () => {
  const { state, stream, patch, ask, say, session } = model()
  stream()(state)
  ask([a, b], true)
  const answer = say(a)
  session.intents.push({
    ...session.intents[0],
    id: 'unknown',
    type: 'unknown',
    status: 'unknown',
    messageId: answer.id,
    entities: {},
  })
  const first = stream()(state, patch())
  assert.deepEqual(first, projectStaffTasks(state))
  assert.equal(first[0].withdrawalChoice?.answer?.messageId, answer.id)
  answer.createdAt += 100
  const changed = stream()(state, patch())
  assert.equal(changed.length, 1)
  assert.equal(changed[0].withdrawalChoice?.answer?.at, answer.createdAt)
  say('营业时间')
  assert.deepEqual(stream()(state, patch()), [projectStaffTasks(state)[0]])
  session.intents[1].feeQuote = { messageId: 'q', replyId: 'r', taskId: 't', revision: 'v' }
  const fee = say('撤回订单 ' + b + ' 的手续费授权')
  fee.caseInfo = { feeClarification: { operation: 'order.refund', orderId: b, intentId: b } }
  const mixed = stream()(state, patch())
  assert.deepEqual(mixed, projectStaffTasks(state))
  assert.equal(mixed[1].feeAuthorizationWithdrawn, true)
  fee.text = '请问手续费'
  const cleared = stream()(state, patch())
  assert.deepEqual(cleared, [projectStaffTasks(state)[1]])
  assert.equal(cleared[0].feeAuthorizationWithdrawn, undefined)
  assert.deepEqual(stream()(state, patch()), [])
  assert.ok(state.tasks.every((t) => !t.withdrawalChoice && !t.feeAuthorizationWithdrawn))
})

test('员工 SSE 投影同步消除提示，后续会话更新不重发关闭候选，坐席与访客均不可见', async (t) => {
  const { admin, guest, open, env } = await fixture(t)
  const v = await open()
  await v.send()
  await v.send('退款 ' + b)
  const operator = await env.account('operator')
  const agent = await env.account('agent')
  const readers = await Promise.all([admin, operator, agent, guest].map((c) => c.events()))
  t.after(async () => {
    await Promise.all(readers.map((r) => r.cancel()))
  })
  await Promise.all(readers.map((r) => r.read()))
  async function send(text: string) {
    await v.send(text)
    const id = v.session().messages.findLast((m) => m.role === 'user')!.id
    const updates = await Promise.all(
      readers.map(async (r) => {
        for (;;) {
          const { data } = await r.read()
          if (data.sessions?.some((s: Session) => s.id === v.id && s.messages.some((m) => m.id === id)))
            return data
        }
      }),
    )
    for (const row of updates.slice(2)) assert.doesNotMatch(JSON.stringify(row), /withdrawalChoice/)
    return updates
      .slice(0, 2)
      .map(({ tasks }) =>
        (tasks as Task[]).filter((job) => job.sessionId === v.id && job.orderOperation === 'order.refund'),
      )
  }
  for (const rows of await send('撤回上一笔退款')) {
    assert.equal(rows.length, 2)
    assert.ok(rows.every((job) => job.withdrawalChoice))
  }
  for (const rows of await send('我不撤了')) {
    assert.equal(rows.length, 2)
    assert.ok(rows.every((job) => !job.withdrawalChoice && job.withdrawalChoiceVersion))
  }
  for (const rows of await send('营业时间')) assert.deepEqual(rows, [])
})

test('任务独立进入与离开审批后只追踪本会话候选，关闭后不扫描租户历史', () => {
  const { state, stream, ask, say, patch, jobs } = model()
  let reads = 0
  const archived = {
    ...state.tasks[0],
    id: 'archive',
    status: 'completed',
    get sessionId() {
      reads++
      return 'other'
    },
  }
  state.tasks.push(archived)
  const owner = state.tasks[0]
  owner.status = 'running'
  stream()(state)
  reads = 0
  ask([a])
  assert.deepEqual(stream()(state, patch()), [])
  const pending = { ...owner, status: 'waiting_approval' }
  state.tasks[0] = pending
  jobs.set(pending.id, pending)
  const [entered] = stream()(state, patch([pending], []))
  assert.ok(entered.withdrawalChoice)
  assert.deepEqual(stream()(state, patch()), [])
  say('不用撤了')
  assert.equal(stream()(state, patch())[0].withdrawalChoice, undefined)
  say('我想问营业时间')
  assert.deepEqual(stream()(state, patch()), [])
  pending.status = 'completed'
  assert.deepEqual(stream()(state, patch([pending], [])), [pending])
  ask([a])
  assert.deepEqual(stream()(state, patch()), [])
  assert.equal(reads, 0)
})
