import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session, Task } from '../shared.ts'
import { appendEvents, mergeRows } from '../web/workspaceDelta.ts'
import { draftKey, SessionMemory } from '../web/sessionMemory.ts'
import { searchConversations, messageMatch } from '../web/sessionSearch.ts'
import { taskMatches } from '../web/taskMatch.ts'

const sample: Session = {
  id: 'thread',
  agentId: 'a',
  name: '小林',
  status: 'active',
  channel: 'chat',
  createdAt: 1,
  updatedAt: 5,
  intents: [],
  messages: [
    { id: 'a', text: '订单[SC90]', createdAt: 2, role: 'user' },
    {
      id: 'b',
      text: '已提交',
      createdAt: 3,
      role: 'assistant',
      attachments: [
        { name: '寄件单.pdf', mime: 'application/pdf', url: 'https://example.invalid/private-file' },
      ],
    },
    { id: 'c', text: '还有一份订单[SC90]', createdAt: 4, role: 'user' },
  ],
}
test('合并增量保留未变对象与顺序，空补丁不重建列表', () => {
  const items = [
    { id: 'a', n: 1 },
    { id: 'b', n: 2 },
  ]
  assert.equal(mergeRows(items, []), items)
  const merged = mergeRows(items, [
    { id: 'new', n: 3 },
    { id: 'newest', n: 4 },
    { id: 'b', n: 5 },
  ])
  assert.equal(merged[2], items[0])
  assert.deepEqual(
    merged.map((row) => row.n),
    [4, 3, 1, 5],
  )
  assert.equal(items[1].n, 2)
})
test('事件列表跳过重叠末尾和同批重复，不复制空增量，超过保留数量时截断最旧项', () => {
  const events = Array.from({ length: 3000 }, (_, i) => ({ id: String(i) }))
  assert.equal(appendEvents(events), events)
  assert.equal(appendEvents(events, events.slice(-2)), events)
  const merged = appendEvents(events, [events.at(-1)!, { id: 'new' }, { id: 'new' }])
  assert.equal(merged[0], events[1])
  assert.equal(merged.length, 3000)
  assert.equal(merged.at(-1)?.id, 'new')
  assert.equal(events.at(-1)?.id, '2999')
  assert.deepEqual(appendEvents([], [{ id: 'before' }, ...events]), events)
})
test('连续输入不会逐字改变收件箱版本，待发、错误和移除更新角标，换身份后丢弃迟到更新', () => {
  const memory = new SessionMemory()
  const key = draftKey(sample)
  const draft = { text: '查订单', files: [], pending: false }
  let notices = 0
  memory.subscribe(() => notices++)
  memory.set(key, draft)
  const visible = memory.snapshot()
  memory.set(key, { ...draft, text: '查订单状态' })
  assert.equal(memory.snapshot(), visible)
  assert.equal(memory.drafts.get(key)?.text, '查订单状态')
  assert.equal(notices, 2)
  assert.notEqual(key, draftKey({ ...sample, status: 'human' }))
  assert.notEqual(key, draftKey({ ...sample, createdAt: 7 }))
  memory.set(key, { ...draft, pending: true })
  memory.set(key, { ...draft, error: '重试' })
  memory.set(key, { ...draft, text: '' })
  assert.equal(memory.snapshot(), visible + 3)
  assert.equal(memory.drafts.size, 0)
  memory.set(key, draft)
  memory.close()
  memory.set(key, draft)
  assert.equal(memory.drafts.size, 0)
  assert.equal(notices, 6)
})
test('消息搜索按最新原文及附件名命中，客户历史不搜索内部会话标识或附件 URL', () => {
  assert.equal(messageMatch(sample, 'thread'), undefined)
  assert.equal(messageMatch(sample, 'private-file'), undefined)
  assert.equal(messageMatch(sample, '寄件')?.snippet, '寄件单.pdf')
  assert.equal(messageMatch(sample, '[sc90]')?.messageId, 'c')
  assert.deepEqual(
    searchConversations([sample], '[sc90]', 10, 1).map((x) => x.messageId),
    ['c'],
  )
  assert.deepEqual(searchConversations([sample], 'thread'), [{ session: sample }])
})
test('工作台任务搜索只读取允许的显示字段，回执编号限显式开启的执行页', () => {
  const task: Task = {
    id: 'task',
    sessionId: 'thread',
    intentId: 'intent',
    status: 'completed',
    capabilityId: 'ship',
    attempts: 0,
    createdAt: 4,
    updatedAt: 5,
    input: { orderId: 'SC90', note: 'internal-note' },
    error: 'internal-error',
    result: 'internal-result',
    receipt: { receiptId: 'bill-89', source: 'entry', reportedAt: 8, executedAt: 7 },
  }
  const cases = new Map([[sample.id, sample]])
  const names = new Map([['ship', '物流查询']])
  for (const word of ['task', 'thread', '小林', '物流', 'sc90'])
    assert.ok(taskMatches(task, word, cases, names))
  for (const word of ['internal', 'bill-89']) assert.ok(!taskMatches(task, word, cases, names))
  assert.ok(taskMatches(task, 'bill-89', cases, names, true))
  assert.ok(!taskMatches({ ...task, input: { orderId: ['internal-note'] } }, 'internal', cases, names))
})
