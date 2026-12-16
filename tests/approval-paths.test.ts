import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalPaths } from '../approvalPaths.ts'
import type { Task } from '../shared.ts'

function job(id: string, dependsOn?: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    dependsOn,
    sessionId: 's',
    intentId: id,
    capabilityId: 'query',
    status: 'queued',
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    input: {},
    ...extra,
  }
}
const root = job('r', undefined, { status: 'waiting_approval', approval: true })

test('只投影根任务的后继，按创建时间及 ID 稳定排序，父节点在子树叶片间居中', () => {
  const tasks = [
    job('c', 'z'),
    job('a', 'r', { createdAt: 2 }),
    job('z', 'r'),
    root,
    job('b', 'z'),
    job('other'),
    job('x', 'other'),
  ]
  const before = structuredClone(tasks)
  const graph = approvalPaths(root, tasks)
  assert.deepEqual(tasks, before)
  assert.deepEqual(approvalPaths(root, tasks.toReversed()), graph)
  assert.deepEqual(
    graph.nodes.map((n) => [n.task.id, n.parent, n.depth, n.slot, n.staged]),
    [
      ['r', undefined, 0, 1, false],
      ['z', 'r', 1, 0.5, true],
      ['b', 'z', 2, 0, true],
      ['c', 'z', 2, 1, true],
      ['a', 'r', 1, 2, true],
    ],
  )
  assert.equal(graph.leaves, 3)
  assert.equal(graph.maxDepth, 2)
  assert.equal(graph.skipped, 0)
  assert.equal(graph.affected, 4)
  assert.equal(graph.pendingApprovals, 0)
  assert.equal(graph.decision, undefined)
})

test('仅连续的可撤销状态会级联，已提前获批的步骤仍可撤销但无需再批', () => {
  const tasks = [
    job('a', 'r', { status: 'paused', approval: true }),
    job('b', 'a', { status: 'waiting_approval' }),
    job('c', 'b', { approval: true, approvedAt: 3 }),
    job('d', 'c', { status: 'running' }),
    job('e', 'd', { approval: true }),
    ...['completed', 'failed', 'cancelled', 'uncertain', 'verifying'].map((status) =>
      job(status, 'r', { status, approval: true }),
    ),
  ]
  const graph = approvalPaths(root, tasks)
  assert.deepEqual(
    graph.nodes.filter((n) => n.staged).map((n) => n.task.id),
    ['a', 'b', 'c'],
  )
  assert.equal(graph.affected, 3)
  assert.equal(graph.pendingApprovals, 3)
  assert.equal(graph.nodes.length, tasks.length + 1)
  assert.equal(graph.nodes.find((n) => n.task.id === 'd')?.task.status, 'running')
  assert.equal(approvalPaths({ ...root, status: 'completed' }, tasks).affected, 0)
})

test('自动重试及批准后失败、取消保留批准决策，手动重试重新待批', () => {
  for (const status of ['queued', 'failed', 'cancelled', 'completed']) {
    assert.equal(approvalPaths({ ...root, status, approvedAt: 3 }, []).decision, 'approve')
  }
  assert.equal(approvalPaths({ ...root, status: 'cancelled' }, []).decision, 'cancel')
  const retry = approvalPaths({ ...root, attempts: 1, approvedAt: undefined }, [])
  assert.equal(retry.decision, undefined)
  assert.equal(retry.leaves, 1)
  assert.equal(retry.maxDepth, 0)
})

test('隔离跨会话、跨沙盒及其后继，忽略循环、重复边和无效 ID', () => {
  const cyclic = { ...root, dependsOn: 'a' }
  const tasks = [
    cyclic,
    job('a', 'r', { sandbox: false }),
    job('a', 'r'),
    job('', 'r'),
    job('foreign', 'r', { sessionId: 't' }),
    job('b', 'foreign'),
    job('sandbox', 'r', { sandbox: true }),
    job('c', 'sandbox'),
  ]
  const graph = approvalPaths(cyclic, tasks)
  assert.deepEqual(
    graph.nodes.map((n) => n.task.id),
    ['r', 'a'],
  )
  assert.equal(graph.skipped, 5)
  assert.equal(graph.leaves, 1)
  assert.equal(graph.affected, 1)
  assert.deepEqual(
    approvalPaths({ ...root, sandbox: true }, tasks).nodes.map((n) => n.task.id),
    ['r', 'sandbox'],
  )
})

test('异常深链限制预览节点数且标记被截断的边', () => {
  const tasks = Array.from({ length: 10000 }, (_, i) => job(String(i), i ? String(i - 1) : 'r'))
  const graph = approvalPaths(root, tasks)
  assert.equal(graph.nodes.length, 2048)
  assert.equal(graph.skipped, 1)
  assert.equal(graph.maxDepth, 2047)
  assert.equal(graph.leaves, 1)
})
