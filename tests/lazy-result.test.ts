import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from './httpFixture.ts'

test('大工具结果按需读取，工作台快照不传正文，重启可查且坐席与访客被拒绝', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const operator = await env.account('operator')
  const agent = await env.account('agent')
  const { id } = await admin.call('/sessions', { agentId: 'mia' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  const task = env.store.state.tasks[0]
  const value = { secretExample: 'long-marker-' + 'x'.repeat(25000) }
  task.result = value
  env.store.emit('execution.completed', id, { result: value }, task.id, task.intentId)
  env.store.save(true)
  const path = '/tasks/' + task.id + '/result'
  async function verify() {
    const fresh = env.store.state.tasks.find((t) => t.id === task.id)!
    assert.equal(typeof Object.getOwnPropertyDescriptor(fresh, 'result')?.get, 'function')
    const stream = await admin.events()
    try {
      const snap = await stream.read()
      assert.equal(snap.data.tasks[0].resultDeferred, true)
      assert.ok(snap.data.events.some((e: { data: { resultDeferred: boolean } }) => e.data.resultDeferred))
      assert.doesNotMatch(JSON.stringify(snap), /long-marker/)
    } finally {
      await stream.cancel()
    }
    assert.deepEqual((await operator.call(path)).result, value)
    assert.deepEqual((await admin.call(path)).result, value)
    assert.deepEqual((await admin.call('/state')).tasks[0].result, value)
    assert.equal((await admin.call('/state?view=summary')).tasks[0].resultDeferred, true)
    const original = Object.getOwnPropertyDescriptor(fresh, 'result')!
    let reads = 0
    Object.defineProperty(fresh, 'result', {
      ...original,
      get() {
        reads++
        return original.get!()
      },
    })
    env.store.save(true)
    assert.equal(reads, 0)
    Object.defineProperty(fresh, 'result', original)
    await guest.call(path, undefined, 403)
    await agent.call(path, undefined, 403)
  }
  await verify()
  await env.reopenWorkspace()
  await verify()
})

test('长输入的全量保存不重复读大结果，修改元数据和替换正文仍按次持久化', async (t) => {
  const env = await environment(t)
  const { id } = await env.admin.call('/sessions', { agentId: 'mia' }, 201)
  await env.admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  const task = env.store.state.tasks[0]
  const text = '模拟长输入'.repeat(1300)
  const result = { answer: 'x'.repeat(25000) }
  task.input.text = text
  task.result = result
  env.store.save(true)
  const descriptor = Object.getOwnPropertyDescriptor(task, 'result')!
  let reads = 0
  Object.defineProperty(task, 'result', {
    ...descriptor,
    get() {
      reads++
      return descriptor.get!()
    },
  })
  env.store.save(true)
  assert.equal(reads, 0)
  task.input.text = text + ' 更新'
  env.store.save(true)
  assert.equal(reads, 1)
  env.store.save(true)
  assert.equal(reads, 1)
  await env.reopenWorkspace()
  const saved = env.store.getTask(task.id)!
  assert.equal(saved.input.text, text + ' 更新')
  assert.deepEqual(saved.result, result)
  saved.result = { answer: '已更新' }
  env.store.save(true)
  await env.reopenWorkspace()
  assert.deepEqual(env.store.getTask(task.id)?.result, { answer: '已更新' })
})
