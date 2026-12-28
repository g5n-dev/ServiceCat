import type { KeyboardEvent } from 'react'

// IME confirmation, held keys and Shift+Enter never submit a second message.
export function sendOnEnter(e: KeyboardEvent<HTMLTextAreaElement>, send: () => void) {
  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
  e.preventDefault()
  if (!e.repeat && !e.currentTarget.readOnly) send()
}
