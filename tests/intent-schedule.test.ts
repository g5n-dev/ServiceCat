import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import type { Intent, Session, State } from '../shared.ts'
import { environment } from './httpFixture.ts'
import { openStore } from '../server/store.ts'
import { createTasks } from '../server/tasks.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-schedule-'))
  function open() {
    const store = openStore(dir, false)
    const { state } = store
    const session: Session = state.sessions[0] ?? {
      id: 'session',
      name: '测试会话',
      agentId: 'mia',
      channel: 'chat',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      intents: [],
    }
    if (!state.sessions.length) state.sessions.push(session)
    const tasks = createTasks(
      { ...store, decrypt: () => assert.fail('仅运行内建能力') },
      new Map([[session.id, session]]),
    )
    function create(
      id: string,
      rank: number,
      calls: { id: string; approval?: boolean; waitMs?: number }[],
      {
        parentIntentId,
        messageId = 'turn',
        orderId = 'SC20260518',
      }: {
        parentIntentId?: string
        messageId?: string
        orderId?: string
      } = {},
    ) {
      const intent: Intent = {
        id,
        messageId,
        rank,
        priority: 100 - rank,
        parentIntentId,
        type: calls[0].id,
        confidence: 1,
        revision: 1,
        status: 'matched',
        entities: { orderId },
        risk: 'low',
        createdAt: Date.now(),
      }
      // Scheduler fixtures use the same durable customer anchor as a live
      // turn. Several ranked jobs may share one request.
      if (!session.messages.some((m) => m.id === messageId))
        session.messages.push({
          id: messageId,
          role: 'user',
          text: '本地调度验证',
          createdAt: intent.createdAt,
        })
      session.intents.push(intent)
      return tasks.create(
        session,
        {
          intent,
          steps: [],
          calls: calls.map((step) => ({ waitMs: 0, approval: false, ...step })),
          waitMs: 0,
        },
        '本地调度验证',
      )
    }
    return {
      tasks,
      state,
      session,
      create,
      wait: () => tasks.wait(state.tasks, AbortSignal.timeout(2500)),
      dispatches: () => state.events.filter((e) => e.type === 'execution.dispatched').map((e) => e.intentId),
      job: (id: string) => state.tasks.find((j) => j.intentId === id)!,
      close() {
        tasks.close()
        store.close()
      },
    }
  }
  let current = open()
  t.after(() => {
    current.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    ...current,
    restart() {
      current.close()
      current = open()
      return current
    },
  }
}

const query = { id: 'order.query' }
const logistics = { id: 'logistics.query' }
const cancel = { id: 'order.cancel', approval: true }

test('同轮可执行根按优先级先启动后并发，跨轮不等待', async (t) => {
  const f = fixture(t)
  // Synchronous SQLite commits may consume the entire 100 ms window under
  // load. Advance the DSL clock only after all three roots are registered.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.session.simulation = { delayMs: 30, fail: false }
  // A lower rank can reach the ready queue first, for example after a restart.
  f.create('low', 2, [logistics])
  f.create('high', 1, [{ ...query, waitMs: 100 }])
  f.create('other', 1, [query], { messageId: 'other-turn' })
  await tick()
  t.mock.timers.tick(99)
  await tick()
  assert.deepEqual(f.dispatches(), ['other'])
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(f.dispatches(), ['other', 'high', 'low'])
  t.mock.timers.tick(30)
  await f.wait()
  assert.deepEqual(f.dispatches(), ['other', 'high', 'low'])
  const index = (intent: string, type: string) =>
    f.state.events.findIndex((e) => e.type === 'execution.' + type && e.intentId === intent)
  assert.ok(index('low', 'dispatched') < index('high', 'completed'))
})

test('多步父流程全部成功才解锁子审批，自动接续孙任务，独立根不被审批阻塞', async (t) => {
  const f = fixture(t)
  const [first, last] = f.create('parent', 1, [query, { ...logistics, approval: true }])
  const [child] = f.create('child', 2, [cancel], { parentIntentId: 'parent' })
  const [leaf] = f.create('leaf', 3, [query], { parentIntentId: 'child' })
  f.create('independent', 4, [query])
  await f.wait()
  assert.equal(first.status, 'completed')
  assert.equal(last.status, 'waiting_approval')
  assert.equal(child.dependsOn, last.id)
  assert.equal(leaf.dependsOn, child.id)
  assert.equal(child.status, 'queued')
  assert.throws(() => f.tasks.task(child.id, 'approve'), /父意图/)
  assert.deepEqual(f.dispatches(), ['parent', 'independent'])
  f.tasks.task(last.id, 'approve')
  await f.wait()
  assert.equal(last.status, 'completed')
  assert.equal(child.status, 'waiting_approval')
  assert.equal(leaf.attempts, 0)
  assert.equal(f.state.orders![0].status, '未发货')
  f.tasks.task(child.id, 'approve')
  await f.wait()
  assert.deepEqual(f.dispatches(), ['parent', 'independent', 'parent', 'child', 'leaf'])
  assert.equal(f.state.orders![0].status, '已取消')
  assert.equal(leaf.status, 'completed')
  assert.equal(f.session.messages.at(-1)?.turnId, 'turn')
  assert.match(f.session.messages.at(-1)!.text, /当前状态为「已取消」/)
})

test('暂停让出同轮启动位置，失败和主动撤销取消整棵子树，手动重试不复活已撤销任务', async (t) => {
  const f = fixture(t)
  const [paused] = f.create('paused', 1, [query])
  f.create('child', 2, [query], { parentIntentId: 'paused' })
  f.create('other', 3, [logistics])
  f.tasks.task(paused.id, 'pause')
  await f.wait()
  assert.deepEqual(f.dispatches(), ['other'])
  f.tasks.task(paused.id, 'resume')
  await f.wait()
  assert.deepEqual(f.dispatches(), ['other', 'paused', 'child'])
  const [failed] = f.create('broken', 1, [query, logistics], { messageId: 'second', orderId: '不存在' })
  const descendants = [
    ...f.create('nested', 2, [query, cancel], { messageId: 'second', parentIntentId: 'broken' }),
    ...f.create('leaf', 3, [query], { messageId: 'second', parentIntentId: 'nested' }),
  ]
  const [approval] = f.create('cancel', 4, [cancel], { messageId: 'second' })
  descendants.push(...f.create('stopped', 5, [query], { messageId: 'second', parentIntentId: 'cancel' }))
  f.tasks.task(approval.id, 'cancel')
  await f.wait()
  assert.equal(failed.status, 'failed')
  assert.ok(descendants.every((j) => j.status === 'cancelled' && !j.attempts))
  f.state.orders!.push({ id: '不存在', status: '未发货', address: '上海' })
  f.tasks.task(failed.id, 'retry')
  await f.wait()
  assert.equal(failed.status, 'completed')
  assert.ok(descendants.every((j) => j.status === 'cancelled' && !j.attempts))
  assert.equal(f.state.orders![0].status, '未发货')
})

test('重启后保留审批依赖和执行次序，父任务结果不明或引用跨轮时禁止子执行', async (t) => {
  const f = fixture(t)
  const [parent] = f.create('parent', 1, [cancel])
  f.create('child', 2, [query], { parentIntentId: 'parent' })
  f.create('mismatch', 1, [query], { messageId: 'second', parentIntentId: 'parent' })
  // These are independent application turns. A single customer message
  // with three competing cancellations cannot authorize any one of them.
  f.create('orphan', 3, [cancel], { parentIntentId: 'absent', messageId: 'orphan-turn' })
  const [uncertain] = f.create('uncertain', 4, [cancel], {
    messageId: 'uncertain-turn',
    orderId: 'SC20260519',
  })
  f.create('unsafe', 5, [query], {
    parentIntentId: 'uncertain',
    messageId: 'uncertain-turn',
    orderId: 'SC20260519',
  })
  // Simulate the recovered checkpoint of a dispatched, non-idempotent write.
  uncertain.safe = false
  uncertain.status = 'running'
  const recovered = f.restart()
  await recovered.wait()
  assert.equal(recovered.job('parent').status, 'waiting_approval')
  assert.equal(recovered.job('child').status, 'queued')
  assert.equal(recovered.job('uncertain').status, 'uncertain')
  for (const intent of ['unsafe', 'mismatch', 'orphan'])
    assert.equal(recovered.job(intent).status, 'cancelled')
  assert.deepEqual(recovered.dispatches(), [])
  recovered.tasks.task(parent.id, 'approve')
  const beforePump = f.restart()
  await beforePump.wait()
  assert.deepEqual(beforePump.dispatches(), ['parent', 'child'])
  assert.equal(beforePump.job('child').status, 'completed')
  const done = f.restart()
  await tick()
  assert.deepEqual(done.dispatches(), ['parent', 'child'])
  assert.equal(done.state.orders![0].status, '已取消')
})

test('旧记录中同一句话关联多个撤单，即使其他申请已取消或结果不明也不代选，子任务不派发', async (t) => {
  const f = fixture(t)
  const [parent] = f.create('parent', 1, [cancel])
  f.create('child', 2, [query], { parentIntentId: 'parent' })
  f.create('orphan', 3, [cancel], { parentIntentId: 'absent' })
  const [uncertain] = f.create('uncertain', 4, [cancel])
  uncertain.safe = false
  uncertain.status = 'running'
  const restored = f.restart()
  await restored.wait()
  assert.equal(restored.job('orphan').status, 'cancelled')
  assert.equal(restored.job('uncertain').status, 'uncertain')
  restored.tasks.task(parent.id, 'approve')
  const recovered = f.restart()
  await recovered.wait()
  assert.equal(recovered.job('parent').status, 'failed')
  assert.match(recovered.job('parent').error!, /多项变更/)
  assert.equal(recovered.job('parent').attempts, 0)
  assert.equal(recovered.job('child').status, 'cancelled')
  assert.deepEqual(recovered.dispatches(), [])
  assert.equal(recovered.state.orders![0].status, '未发货')
})

test('HTTP 真实意图识别后暂停嵌套写入，重启和恢复都不能越过父子审批', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const read = async (): Promise<State> => admin.call('/state')
  const { policy, rules } = await read()
  await admin.call('/policy', { ...policy, approval: 'all' })
  await admin.call('/rules/priority/apply', {
    base: rules,
    rules: rules.map(({ id, priority }) => ({
      id,
      priority,
      parentId: id === 'order.cancel' ? 'order.query' : undefined,
    })),
  })
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const path = '/sessions/' + id
  await guest.call(path + '/partial', { text: '帮我查一下订单' })
  await guest.call(path + '/messages', { text: '帮我查询昨天的订单，没发货就取消' })
  const before = await read()
  const parent = before.tasks.find((j) => j.capabilityId === 'order.query')!
  const child = before.tasks.find((j) => j.capabilityId === 'order.cancel')!
  assert.equal(parent.status, 'waiting_approval')
  assert.equal(child.status, 'queued')
  assert.equal(child.dependsOn, parent.id)
  const action = (job: string, op: string, status = 200) => admin.call('/tasks/' + job + '/' + op, {}, status)
  await action(child.id, 'approve', 400)
  await action(child.id, 'pause')
  await action(parent.id, 'approve')
  await reopenWorkspace()
  const paused = await read()
  assert.equal(paused.tasks.find((j) => j.id === parent.id)?.status, 'completed')
  assert.equal(paused.tasks.find((j) => j.id === child.id)?.status, 'paused')
  await action(child.id, 'resume')
  const pending = await read()
  assert.equal(pending.tasks.find((j) => j.id === child.id)?.status, 'waiting_approval')
  assert.equal(pending.orders![0].status, '未发货')
  await action(child.id, 'approve')
  await action(child.id, 'approve', 400)
  const done = await read()
  assert.equal(done.orders![0].status, '已取消')
  assert.deepEqual(
    done.events.filter((e) => e.type === 'execution.dispatched').map((e) => e.taskId),
    [parent.id, child.id],
  )
  assert.match((await guest.call('/state')).sessions[0].messages.at(-1).text, /订单 SC20260518 已取消/)
})
