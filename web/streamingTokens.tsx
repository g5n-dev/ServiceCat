import { useSyncExternalStore } from 'react'
import type { Message } from '../shared'
import type { Token } from '../workspaceContracts'

const messageTokens = new Map<string, string>()
const sessionMessages = new Map<string, Set<string>>()
const subscribers = new Map<string, Set<() => void>>()

function notify(messageId: string) {
  const listeners = subscribers.get(messageId)
  if (listeners) for (const fn of listeners) fn()
}

export function publishStreamingTokens(updates: Token[]) {
  for (const { sessionId, messageId, text } of updates) {
    if (messageTokens.get(messageId) === text) continue
    messageTokens.set(messageId, text)
    let set = sessionMessages.get(sessionId)
    if (!set) sessionMessages.set(sessionId, (set = new Set()))
    set.add(messageId)
    notify(messageId)
  }
}

export function clearSessionStreamingTokens(sessionIds: Iterable<string>) {
  for (const sessionId of sessionIds) {
    const ids = sessionMessages.get(sessionId)
    if (!ids) continue
    sessionMessages.delete(sessionId)
    for (const messageId of ids) {
      if (messageTokens.delete(messageId)) notify(messageId)
    }
  }
}

export function resetStreamingTokens() {
  if (!messageTokens.size) return
  const changed = [...messageTokens.keys()]
  messageTokens.clear()
  sessionMessages.clear()
  for (const id of changed) notify(id)
}

const noopSubscribe = () => () => {}

export function useStreamingText(message?: Pick<Message, 'id' | 'text' | 'streaming'>): string {
  const id = message?.streaming ? message.id : ''
  const live = useSyncExternalStore(
    id
      ? (listener) => {
          let set = subscribers.get(id)
          if (!set) subscribers.set(id, (set = new Set()))
          set.add(listener)
          return () => {
            set.delete(listener)
            if (!set.size) subscribers.delete(id)
          }
        }
      : noopSubscribe,
    () => (id ? messageTokens.get(id) : undefined),
  )
  return live ?? message?.text ?? ''
}

export function StreamingText({
  message,
  fallback = '',
}: {
  message: Pick<Message, 'id' | 'text' | 'streaming'>
  fallback?: string
}) {
  const text = useStreamingText(message)
  return <>{text || (message.streaming ? fallback : '')}</>
}
