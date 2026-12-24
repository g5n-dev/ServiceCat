import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executionList } from '../web/executionList.ts'
import type { Task } from '../shared.ts'

function task(id: string, status: string): Task {
  return {
    id,
    sessionId: 's',
    intentId: 'i',
    capabilityId: 'order.query',
    status,
    createdAt: 0,
    updatedAt: 0,
    attempts: 0,
    input: { orderId: 'SC01' },
  }
}

test('任务筛选、端侧复核和各组计数共用同一授权范围', () => {
  const receipt = { receiptId: 'secret-id', executedAt: 1, reportedAt: 2, source: 'entry' as const }
  const tasks: Task[] = [
    { ...task('new', 'waiting_approval'), receipt },
    { ...task('old', 'waiting_approval'), receipt: { ...receipt, review: 'accepted' } },
    task('queued', 'queued'),
    task('cancelled', 'cancelled'),
    { ...task('other', 'uncertain'), capabilityId: 'logistics.query' },
  ]
  const select = (admin: boolean, query: string, cap = '', section = 'receipts') =>
    executionList(tasks, new Map(), new Map(), admin, { cap, query, section })
  const review = select(true, 'sc01', 'order.query')
  assert.deepEqual(
    review.rows.map((t) => t.id),
    ['new'],
  )
  assert.deepEqual(review.capabilities, ['order.query', 'logistics.query'])
  assert.deepEqual(Object.fromEntries(review.tabs.map((t) => [t.key, t.count])), {
    all: 4,
    approval: 2,
    receipts: 1,
    live: 1,
    issues: 0,
    done: 0,
    cancelled: 1,
  })
  const operator = select(false, 'secret-id')
  assert.equal(operator.tab, 'all')
  assert.equal(
    operator.tabs.some((t) => t.key === 'receipts'),
    false,
  )
  assert.equal(operator.rows.length, 0)
  assert.deepEqual(
    select(true, ' secret-ID ', '', 'approval').rows.map((t) => t.id),
    ['new', 'old'],
  )
})

test('默认任务视图不读取工具参数或大结果，过滤任务保留服务端顺序', () => {
  const tasks = ['completed', 'paused', 'running', 'failed'].map((s, i) => task('task' + i, s))
  for (const job of tasks) {
    for (const field of ['input', 'result'])
      Object.defineProperty(job, field, {
        get() {
          throw Error('should not materialize ' + field)
        },
      })
  }
  const list = executionList(tasks, new Map(), new Map(), true, { cap: '', query: '', section: 'live' })
  assert.deepEqual(
    list.rows.map((t) => t.id),
    ['task1', 'task2'],
  )
  assert.equal(list.tabs.find((t) => t.key === 'issues')!.count, 1)
})
