import type { Task } from './shared.ts'

type PathNode = {
  task: Task
  parent?: string
  depth: number
  slot: number
  staged: boolean
}

// Match the pending states in server/tasks.ts. A running worker or a finished
// step breaks the cancellation chain, even if later jobs are still queued.
const pending = new Set(['waiting_approval', 'queued', 'paused'])
const maxNodes = 2048

export function approvalPaths(root: Task, tasks: Task[]) {
  const children = new Map<string, Task[]>()
  for (const task of tasks) {
    if (typeof task.dependsOn !== 'string' || !task.dependsOn) continue
    const siblings = children.get(task.dependsOn) ?? []
    siblings.push(task)
    children.set(task.dependsOn, siblings)
  }

  let leaves = 0,
    skipped = 0,
    maxDepth = 0,
    affected = 0,
    pendingApprovals = 0
  const decision: 'approve' | 'cancel' | undefined = root.approvedAt
    ? 'approve'
    : root.status === 'cancelled'
      ? 'cancel'
      : undefined
  const seen = new Set([root.id])
  const nodes: PathNode[] = [{ task: root, depth: 0, slot: 0, staged: false }]
  function frame(node: PathNode) {
    const next = children.get(node.task.id) ?? []
    next.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return { node, next, index: 0, firstLeaf: leaves }
  }

  // Emit parents before children. Finalize each slot on the way back up so
  // even deep chains and malformed cycles never recurse on the JS call stack.
  const stack = [frame(nodes[0])]
  while (stack.length) {
    const current = stack[stack.length - 1]
    const parent = current.node
    if (current.index === current.next.length) {
      if (leaves === current.firstLeaf) leaves++
      parent.slot = (current.firstLeaf + leaves - 1) / 2
      stack.pop()
      continue
    }
    const task = current.next[current.index++]
    if (
      task.sessionId !== root.sessionId ||
      Boolean(task.sandbox) !== Boolean(root.sandbox) ||
      typeof task.id !== 'string' ||
      !task.id ||
      seen.has(task.id) ||
      nodes.length >= maxNodes
    ) {
      skipped++
      continue
    }
    seen.add(task.id)
    const staged = (parent.depth === 0 ? pending.has(root.status) : parent.staged) && pending.has(task.status)
    const node = { task, parent: parent.task.id, depth: parent.depth + 1, slot: 0, staged }
    nodes.push(node)
    stack.push(frame(node))
    maxDepth = Math.max(maxDepth, node.depth)
    if (staged) affected++
    if (
      !task.approvedAt &&
      (task.status === 'waiting_approval' ||
        (task.approval && (pending.has(task.status) || task.status === 'created')))
    )
      pendingApprovals++
  }
  return { nodes, leaves, skipped, maxDepth, decision, affected, pendingApprovals }
}
