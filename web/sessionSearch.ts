import { streamingText } from './streamingDrafts.ts'
import type { Session } from '../shared'

export type SessionMatch = { session: Session; messageId?: string; snippet?: string }

export function snippet(text: string, offset: number, length: number) {
  const start = Math.max(0, offset - 16)
  const stop = offset + Math.min(length, 50) + 44
  return (start ? '…' : '') + text.slice(start, stop).replace(/\s+/g, ' ') + (stop < text.length ? '…' : '')
}

// Stop at the visible result limit. Only public message text and filenames
// are searchable, never attachment bytes or backstage event details.
export function searchConversations(sessions: Session[], term: string, limit = 20, perSession = 3) {
  const results: SessionMatch[] = []
  for (const session of sessions) {
    if (results.length >= limit) break
    if (!term || session.name.toLowerCase().includes(term) || session.id.toLowerCase().includes(term)) {
      results.push({ session })
      continue
    }
    let count = 0
    for (let i = session.messages.length - 1; i >= 0 && count < perSession && results.length < limit; i--) {
      const message = session.messages[i]
      const hit = matchText(session, message, term)
      if (!hit) continue
      results.push(hit)
      count++
    }
  }
  return results
}

function matchText(
  session: Session,
  message: Session['messages'][number],
  term: string,
): SessionMatch | undefined {
  // Sample in-progress text when searching. Never rescan the workspace
  // merely because another answer emitted a token.
  const text = streamingText(message)
  const offset = text.toLowerCase().indexOf(term)
  const filename =
    offset < 0 ? message.attachments?.find((f) => f.name?.toLowerCase().includes(term))?.name : undefined
  if (offset < 0 && !filename) return
  return {
    session,
    messageId: message.id,
    snippet: filename || snippet(text, offset, term.length),
  }
}

// Customer history matches visible content only, never workspace names or IDs.
export function messageMatch(session: Session, term: string) {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const hit = matchText(session, session.messages[i], term)
    if (hit) return hit
  }
}
