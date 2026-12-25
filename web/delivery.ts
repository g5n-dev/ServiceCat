import { useHasStreamingText } from './streamingTokens'
import { useEffect, useState, useLayoutEffect, useRef } from 'react'
import type { RecognitionEvidence } from '../recognition'
import type { Session } from '../shared'
import { api } from './ui'

// Only bound the browser's wait for a response. Delivery is never replayed here,
// and aborting this fetch does not issue a session interrupt or cancel tasks.
export async function postWithDeadline<T = unknown>(path: string, body: unknown, processing?: () => boolean) {
  const controller = new AbortController()
  const started = Date.now()
  function check() {
    // The gateway accepts model timeouts of up to five minutes. SSE can
    // confirm that this specific message is still being processed.
    if (processing?.() && Date.now() - started < 330_000) {
      timer = window.setTimeout(check, 5_000)
      return
    }
    controller.abort(new DOMException('连接超时，请重试', 'TimeoutError'))
  }
  let timer = window.setTimeout(check, 20_000)
  try {
    return await api<T>(path, body, 'POST', controller.signal)
  } finally {
    window.clearTimeout(timer)
  }
}

export function useDelivery(sessions: Session[]) {
  const latest = useRef(sessions)
  useLayoutEffect(() => {
    latest.current = sessions
  }, [sessions])
  return (
    id: string,
    payload: {
      clientMessageId: string
      recognition?: RecognitionEvidence
      text: string
      role?: string
      expectedStatus?: string
      attachments?: unknown
    },
  ) =>
    postWithDeadline('/sessions/' + id + '/messages', payload, () => {
      const s = latest.current.find((item) => item.id === id)
      if (s?.status !== 'active') return false
      const message = s.messages.findLast((m) => m.role === 'user')
      if (message?.clientMessageId !== payload.clientMessageId) return false
      const last = s.messages.at(-1)
      return last === message || !!last?.streaming
    })
}

// Show a temporary acknowledgement only for the current unanswered input.
// It is never a message, a model input or a replayable speech item.
export function useWaitingReply(session?: Session) {
  const pending = session?.pendingReply
  const [shown, show] = useState<string>()
  const draft =
    pending &&
    session?.messages.findLast((m) => m.streaming && m.role === 'assistant' && m.turnId === pending.turnId)
  const hasOutput =
    useHasStreamingText(draft) ||
    (!!pending &&
      session?.messages.some((m) => m.role === 'assistant' && m.turnId === pending.turnId && !!m.text))
  useEffect(() => {
    if (!pending || hasOutput) return
    const timer = window.setTimeout(
      () => show(pending.turnId),
      Math.max(0, 2000 - (Date.now() - pending.startedAt)),
    )
    return () => clearTimeout(timer)
  }, [pending?.turnId, pending?.startedAt, hasOutput])
  return pending && !hasOutput && shown === pending.turnId ? pending.text : undefined
}
