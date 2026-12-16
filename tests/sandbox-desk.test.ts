import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('坐席状态与实时更新只带沙盒标记，普通仿真不误标，客户不能启用或查看沙盒', async (t) => {
  const { admin, guest, account } = await environment(t)
  const desk = await account('agent')
  const operator = await account('operator')
  const config = {
    tools: { 'private.lookup': { kind: 'success', result: { notes: 'fixture-private-tool' } } },
    model: 'fixture-private-reply',
  }
  const normal = { agentId: 'mia', channel: 'phone', simulation: { delayMs: 0, fail: false } }
  const draft = { ...normal, simulation: { ...normal.simulation, sandbox: config } }
  const text = { text: '查订单 SC20260519' }
  const live = await admin.call('/sessions', normal, 201)
  const sample = await admin.call('/sessions', draft, 201)
  for (const session of [live, sample]) await admin.call('/sessions/' + session.id + '/messages', text)
  const check = (view: Pick<State, 'sessions' | 'tasks'>) => {
    assert.deepEqual(Object.keys(view).sort(), ['sessions', 'tasks'])
    for (const session of view.sessions) {
      assert.equal(session.sandbox, session.id === sample.id ? true : undefined)
      for (const key of ['simulation', 'sandboxOrders', 'intents']) assert.ok(!Object.hasOwn(session, key))
    }
    for (const task of view.tasks) {
      assert.equal(task.sandbox, task.sessionId === sample.id ? true : undefined)
      for (const key of ['input', 'result', 'error', 'intentId']) assert.ok(!Object.hasOwn(task, key))
    }
    assert.doesNotMatch(JSON.stringify(view), /fixture-private|private\.lookup/)
  }
  const initial = await desk.call('/state')
  assert.equal(initial.sessions.length, 2)
  assert.equal(initial.tasks.length, 2)
  check(initial)
  for (const staff of [admin, operator]) {
    const state: State = await staff.call('/state')
    assert.deepEqual(state.sessions.find((s) => s.id === sample.id)?.simulation?.sandbox, config)
  }
  await desk.call('/sessions', draft, 403)
  await desk.call('/tasks/' + initial.tasks[0].id + '/retry', {}, 403)
  const events = await desk.events()
  try {
    const snapshot = await events.read()
    assert.equal(snapshot.type, 'snapshot')
    assert.deepEqual(snapshot.data, initial)
    await admin.call('/sessions/' + sample.id + '/messages', { text: '查询物流 SC20260519' })
    let found = false
    while (!found) {
      const patch = await events.read()
      assert.equal(patch.type, 'patch')
      check(patch.data)
      found = patch.data.tasks.some(
        (task: State['tasks'][number]) =>
          task.capabilityId === 'logistics.query' && task.status === 'completed',
      )
    }
    await guest.call('/sessions', { sandbox: true }, 400)
    await guest.call('/sessions', draft, 400)
    const mine = await guest.call('/sessions', {}, 201)
    assert.equal(mine.sandbox, undefined)
    assert.equal(mine.simulation, undefined)
    const visible = await guest.call('/state')
    assert.deepEqual(visible.sessions, [mine])
    assert.ok(!Object.hasOwn(visible, 'tasks'))
    assert.doesNotMatch(JSON.stringify(visible), /sandbox|fixture-private/)
    await guest.call('/sessions/' + sample.id + '/messages', text, 403)
  } finally {
    await events.cancel()
  }
})
