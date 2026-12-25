import { streamingText } from './streamingDrafts.ts'
import type { Session } from '../shared'

export type SessionMatch = { session: Session; messageId?: string; snippet?: string }

function snippet(text: string, offset: number, length: number) {
  const start = Math.max(0, offset - 16)
  const stop = offset + Math.min(length, 50) + 44
  return (start ? '…' : '') + text.slice(start, stop).replace(/\s+/g, ' ') + (stop < text.length ? '…' : '')
}

// Stop at the visible result limit. Only public message text and filenames
// are searchable, never attachment bytes or backstage event details.
export function searchConversations(sessions: Session[], term: string, limit = 20) {
  const results: SessionMatch[] = []
  for (const session of sessions) {
    if (results.length >= limit) break
    if (!term || session.name.toLowerCase().includes(term) || session.id.toLowerCase().includes(term)) {
      results.push({ session })
      continue
    }
    let count = 0
    for (let i = session.messages.length - 1; i >= 0 && count < 3 && results.length < limit; i--) {
      const message = session.messages[i]
      // Sample in-progress text when searching. Never rescan the workspace
      // merely because another answer emitted a token.
      const text = streamingText(message)
      const offset = text.toLowerCase().indexOf(term)
      const filename =
        offset < 0 ? message.attachments?.find((f) => f.name.toLowerCase().includes(term))?.name : undefined
      if (offset < 0 && !filename) continue
      results.push({
        session,
        messageId: message.id,
        snippet: filename || snippet(text, offset, term.length),
      })
      count++
    }
  }
  return results
}
