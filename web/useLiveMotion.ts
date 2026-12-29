import { useLayoutEffect, useRef } from 'react'
import type { Message } from '../conversation'
import { usePreferences } from './Preferences'
import { motionAllowed } from './motion'

// Follow real line wraps and card/image resizes. Token events that only
// change a few glyphs never have to synchronously measure scrollHeight.
export function useLiveTail(
  sessionId: string | undefined,
  messages: Message[] | undefined,
  following: boolean,
) {
  const body = useRef<HTMLDivElement>(null)
  const { signalMotion } = usePreferences()
  const lastPin = useRef<number | undefined>(undefined)
  // A scroll event can be delivered *after* the next patch has resized
  // the viewport but *before* ResizeObserver follows that new bottom.
  // An unchanged programmatic position is not a move into history.
  function readingHistory(el: HTMLElement, threshold = 20) {
    if (following && el.scrollTop === lastPin.current) return false
    return el.scrollHeight - el.clientHeight - el.scrollTop > threshold
  }
  const count = messages?.length ?? 0
  const tail = messages?.at(-1)?.id
  const last = useRef<{ sessionId?: string; count: number; tail?: string }>(undefined)
  useLayoutEffect(() => {
    lastPin.current = undefined
    const content = body.current
    const viewport = content?.parentElement
    if (!content || !viewport || !following) return
    // A resize (e.g. an attachment tray opening) can run before React has
    // processed the user's scroll event. Never undo that move into history.
    let lastTop = viewport.scrollTop
    const observer = new ResizeObserver(() => {
      const top = viewport.scrollTop
      const bottom = viewport.scrollHeight - viewport.clientHeight
      if (top < lastTop && bottom - top >= 24) return
      viewport.scrollTop = bottom
      lastTop = viewport.scrollTop
      lastPin.current = lastTop
    })
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [sessionId, following])

  useLayoutEffect(() => {
    const before = last.current
    if (before && before.sessionId === sessionId && before.count === count && before.tail === tail) return
    last.current = { sessionId, count, tail }
    const added = count - (before?.count ?? 0)
    // Ignore first snapshots, reconnect batches, corrections, history
    // prepends and every subsequent delta for the same message.
    if (
      !following ||
      !before ||
      before.sessionId !== sessionId ||
      added < 1 ||
      added > 3 ||
      (before.count && messages?.[before.count - 1]?.id !== before.tail) ||
      !body.current ||
      !signalMotion ||
      !motionAllowed()
    )
      return
    let node = body.current.lastElementChild
    if (!node?.hasAttribute('data-live-item')) node = node?.previousElementSibling ?? null
    for (let i = 0; i < added && node?.hasAttribute('data-live-item'); i++) {
      node.animate?.(
        [
          { opacity: 0.5, translate: '0 5px' },
          { opacity: 1, translate: '0 0' },
        ],
        { id: 'live-arrival', duration: 210, easing: 'cubic-bezier(.2,.8,.25,1)' },
      )
      node = node.previousElementSibling
    }
  }, [sessionId, count, tail, following, messages, signalMotion])
  useLayoutEffect(() => {
    if (signalMotion) return
    for (const animation of body.current?.getAnimations?.({ subtree: true }) ?? [])
      if (animation.id === 'live-arrival') animation.cancel()
  }, [signalMotion])
  return { body, readingHistory, signalMotion }
}

// One bounded pulse per actual change, never on mount or context switches.
// Do not remount the element (reading focus and text selection must survive).
export function useLiveSignal<T extends Element>(
  scope: string | undefined,
  value: number | string | undefined,
  enabled = true,
) {
  const ref = useRef<T>(null)
  const last = useRef({ scope, value })
  const pulse = useRef<Animation | undefined>(undefined)
  useLayoutEffect(() => () => pulse.current?.cancel(), [scope, enabled])
  useLayoutEffect(() => {
    const before = last.current
    last.current = { scope, value }
    if (
      !enabled ||
      !ref.current ||
      before.scope !== scope ||
      before.value === value ||
      before.value == null ||
      value == null ||
      pulse.current?.playState === 'running' ||
      !motionAllowed()
    )
      return
    pulse.current = ref.current.animate?.(
      [
        {
          opacity: 0.8,
          translate: '0 1px',
          backgroundColor: 'color-mix(in srgb, var(--accent) 21%, transparent)',
        },
        { opacity: 1, translate: '0 0', offset: 0.38 },
        { opacity: 1, translate: '0 0' },
      ],
      { id: 'live-signal', duration: 620, easing: 'cubic-bezier(.2,.8,.25,1)' },
    )
  }, [scope, value, enabled])
  return ref
}
