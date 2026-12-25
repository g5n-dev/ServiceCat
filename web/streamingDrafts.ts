import type { Message, Session } from '../shared'
import type { Token } from '../workspaceContracts'

class Draft {
  readonly listeners = new Set<() => void>()
  text: string
  constructor(text: string) {
    this.text = text
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

// Renderers keep the exact message objects decoded from the SSE frame. Weak
// keys let the old React tree finish rendering its own value during a patch,
// without keeping retired workspaces, sessions or transcripts alive.
const drafts = new WeakMap<Message, Draft>()

// One index per connection. Only the latest snapshot/patch can declare live
// messages. Unknown and late tokens never create entries or resurrect a reply.
export function streamingTokens() {
  const sessions = new Map<string, Map<string, Draft>>()
  return {
    clear: () => sessions.clear(),
    bind(changes: Pick<Session, 'id' | 'messages'>[]) {
      for (const session of changes) {
        sessions.delete(session.id)
        let active: Map<string, Draft> | undefined
        for (const message of session.messages) {
          if (!message.streaming) continue
          if (!active) sessions.set(session.id, (active = new Map()))
          const draft = new Draft(message.text)
          drafts.set(message, draft)
          active.set(message.id, draft)
        }
      }
    },
    publish(updates: Token[]) {
      for (const { sessionId, messageId, text } of updates) {
        const draft = sessions.get(sessionId)?.get(messageId)
        if (!draft || draft.text === text) continue
        // Each frame is cumulative, not a suffix.
        draft.text = text
        for (const fn of draft.listeners) fn()
      }
    },
  }
}

const noopSubscribe = () => () => {}
export function subscribeToMessage(message?: Message) {
  return (message?.streaming ? drafts.get(message)?.subscribe : undefined) ?? noopSubscribe
}
export function streamingText(message?: Message) {
  return (message?.streaming ? drafts.get(message)?.text : undefined) ?? message?.text ?? ''
}
