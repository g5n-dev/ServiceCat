import type { Session, Task } from '../shared'

// Only the admin execution page opts into receipt lookups. Never index
// arbitrary task arguments, result bodies or internal errors in navigation.
export function taskMatches(
  task: Task,
  term: string,
  sessions: ReadonlyMap<string, Session>,
  names: ReadonlyMap<string, string>,
  receipts = false,
) {
  return (
    !term ||
    [
      task.id,
      task.sessionId,
      task.capabilityId,
      names.get(task.capabilityId),
      sessions.get(task.sessionId)?.name,
      typeof task.input.orderId === 'string' || typeof task.input.orderId === 'number'
        ? task.input.orderId
        : undefined,
      receipts ? task.receipt?.receiptId : undefined,
    ]
      .join(' ')
      .toLowerCase()
      .includes(term)
  )
}
