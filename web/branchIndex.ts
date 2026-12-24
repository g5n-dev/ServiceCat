import type { Session } from '../conversation'

// Key by both identifiers. A repeated utterance or the same ordinal in an
// inherited transcript does not make it a fork point.
export function branchIndex(sessions: readonly Session[]) {
  const index = new Map<string, Map<string, Session[]>>()
  for (const child of sessions) {
    const fork = child.fork
    if (!fork || fork.sessionId === child.id) continue
    let parent = index.get(fork.sessionId)
    if (!parent) index.set(fork.sessionId, (parent = new Map()))
    const siblings = parent.get(fork.messageId)
    if (siblings) siblings.push(child)
    else parent.set(fork.messageId, [child])
  }
  return index
}
