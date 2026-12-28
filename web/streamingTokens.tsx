import { useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react'
import type { Message } from '../shared'
import { streamingText, subscribeToMessage } from './streamingDrafts'

// A waiting acknowledgement expires on the first text. Its parent doesn't
// need to re-render on every subsequent token.
export function useHasStreamingText(message?: Message) {
  return useSyncExternalStore(subscribeToMessage(message), () => !!streamingText(message))
}

export function ReplyWait({ children }: { children: string }) {
  return (
    <span className="reply-wait" aria-live="polite">
      {children}
    </span>
  )
}

export function StreamingText({
  message,
  fallback = '',
  follow,
}: {
  message: Message
  fallback?: ReactNode
  follow?: () => void
}) {
  const text = useSyncExternalStore(subscribeToMessage(message), () => streamingText(message))
  useLayoutEffect(() => {
    follow?.()
  }, [text])
  return text || fallback
}
