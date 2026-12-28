import type { Session } from '../shared'

// An AI handover confirmation is not an agent reply. Start the clock at
// the first customer message in the most recent uninterrupted group.
export function waitingSince(s: Session) {
  let since: number | undefined
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const message = s.messages[i]
    if (
      message.inherited ||
      message.role === 'operator' ||
      (message.role === 'assistant' && since !== undefined)
    )
      break
    if (message.role === 'user') since = message.createdAt
  }
  return since
}
