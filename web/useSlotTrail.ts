import { useLayoutEffect, useRef } from 'react'
import type { Intent, Task } from '../shared'
import { useSignalMotion } from './Preferences'
import { motionAllowed } from './motion'
import './slot-trail.css'

type Link = {
  actor?: Intent
  // A new immutable observation, never a timer or an inferred tool status.
  token?: string
  dispatch?: Task
  replay?: boolean
}

function centre(el?: Element | null) {
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  // Skip clipped content, hidden sidebars and elements behind another dialog.
  if (!el.contains(document.elementFromPoint(x, y))) return
  return { x, y }
}

// The overlay contains no text or business values. It has no hit area and
// uses the same top layer as the target, including inside nested dialogs.
function connect(host: HTMLElement, actor: Intent, dispatch?: Task) {
  const scope = host.closest('.dr-detail, .sessions, .voice-log')
  if (!scope || !motionAllowed()) return
  const layer = document.createElement('div')
  layer.className = 'ig-transfer'
  layer.dataset.route = dispatch ? 'dispatch' : 'bind'
  layer.setAttribute('aria-hidden', 'true')
  const animations: Animation[] = []
  const located = host.querySelector<HTMLElement>('[data-bound][data-located]')
  for (const row of located ? [located] : host.querySelectorAll<HTMLElement>('[data-bound]')) {
    const field = row.dataset.bound!
    if (!Object.hasOwn(actor.entities, field)) continue
    if (dispatch && (dispatch.intentId !== actor.id || dispatch.input[field] !== actor.entities[field]))
      continue
    const token = CSS.escape(actor.id + ':' + field)
    const source = dispatch
      ? row.closest('.ig-well')
      : scope.querySelector('.dt-entity[data-slot-ref~="' + token + '"]')
    const destination = dispatch
      ? host.querySelector('.ig-wheel[data-kind="flow"] .ig-well')
      : (row.closest('.ig-well') ?? row)
    const from = centre(source)
    const to = centre(destination)
    if (!from || !to) continue
    const dx = to.x - from.x,
      dy = to.y - from.y
    const distance = Math.hypot(dx, dy)
    if (distance < 34) continue
    if (!layer.isConnected) (host.closest('dialog') ?? document.body).append(layer)
    const base = layer.getBoundingClientRect()
    const bend = Math.min(44, distance * 0.15)
    const frames = Array.from({ length: 19 }, (_, n) => {
      const t = n / 18
      const h = 4 * t * (1 - t) * bend
      const x = from.x - base.left + dx * t + (h * dy) / distance
      const y = from.y - base.top + dy * t - (h * Math.abs(dx)) / distance
      return { transform: 'translate3d(' + x + 'px,' + y + 'px,0)', opacity: Math.min(1, t * 7, (1 - t) * 5) }
    })
    for (let i = 0; i < 3; i++) {
      const dot = document.createElement('i')
      layer.append(dot)
      animations.push(
        dot.animate(frames, {
          id: 'slot-' + layer.dataset.route,
          duration: Math.max(320, Math.min(510, 255 + distance * 0.43)),
          delay: i * 42,
          easing: 'cubic-bezier(.32,.02,.37,1)',
          fill: 'both',
        }),
      )
    }
    if (animations.length >= 6) break
  }
  if (!animations.length) return
  function stop() {
    document.removeEventListener('focusin', stop)
    window.removeEventListener('scroll', stop, true)
    window.removeEventListener('resize', stop)
    document.removeEventListener('visibilitychange', stop)
    for (const a of animations) a.cancel()
    layer.remove()
  }
  document.addEventListener('focusin', stop)
  window.addEventListener('scroll', stop, true)
  window.addEventListener('resize', stop)
  document.addEventListener('visibilitychange', stop)
  void Promise.allSettled(animations.map((a) => a.finished)).then(stop)
  return stop
}

export function useSlotTrail({ actor, token, dispatch, replay }: Link) {
  const host = useRef<HTMLDivElement>(null)
  const enabled = useSignalMotion()
  const seen = useRef(new Set<string>())
  useLayoutEffect(() => {
    seen.current.clear()
  }, [actor?.id])
  useLayoutEffect(() => {
    if (!token || !actor) {
      if (replay) seen.current.clear()
      return
    }
    if (seen.current.has(token)) return
    if (replay) seen.current.clear()
    seen.current.add(token)
    if (!enabled || !motionAllowed()) return
    // Wait for message arrival, wheel position and live-tail scrolling to settle.
    let cancel: (() => void) | undefined
    const timer = window.setTimeout(() => {
      if (host.current) cancel = connect(host.current, actor, dispatch)
    }, 100)
    return () => {
      clearTimeout(timer)
      cancel?.()
    }
  }, [actor?.id, token, enabled, replay])
  return host
}
