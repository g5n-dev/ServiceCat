import { createContext, useContext, useEffect, useRef } from 'react'
import { quietMotion } from './motion'
import './cat-mark.css'

export type CatColor = 'emerald' | 'blue' | 'violet' | 'amber'
// Agent values select bundled palettes only, never a URL.
export function agentCatColor(value?: string): CatColor | undefined {
  const color = value?.startsWith('servicecat:') ? value.slice('servicecat:'.length) : undefined
  if (color === 'emerald' || color === 'blue' || color === 'violet' || color === 'amber') return color
}
export const CatColorContext = createContext<CatColor>('emerald')
export const CatMotionContext = createContext(true)

// Bookmarks, the voice canvas and the animated mark share the same vector paths.
const artwork = '/cat.svg?v=peek#'
export const catUrl = (color: CatColor) => artwork + color

type Props = { size?: number; color?: CatColor; motion?: boolean | 'greet' }
export function CatMark({ size, color, motion }: Props) {
  const active = useContext(CatColorContext)
  const palette = color ?? active
  return motion ? (
    <PeekingCat size={size} color={palette} greet={motion === 'greet'} />
  ) : (
    <img alt="" width={size} src={catUrl(palette)} />
  )
}

function PeekingCat({ size, color, greet }: { size?: number; color: CatColor; greet: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  const enabled = useContext(CatMotionContext)
  const allowGreeting = useRef(true)
  useEffect(() => {
    if (!enabled) {
      allowGreeting.current = false
      return
    }
    const mark = ref.current!
    // The hit target stays put while the artwork leans beyond its bounds.
    const host = mark.closest<HTMLElement>('button, .sc-core, .sc-wordmark') ?? mark
    const reduced = matchMedia(quietMotion)
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    function rest() {
      clearTimeout(timer)
      delete mark.dataset.peek
      mark.style.removeProperty('--look-x')
      mark.style.removeProperty('--look-y')
    }
    function look(x: number, y: number) {
      if (document.hidden || reduced.matches) return
      clearTimeout(timer)
      mark.style.setProperty('--look-x', String(x))
      mark.style.setProperty('--look-y', String(y))
      mark.dataset.peek = 'true'
    }
    function hello() {
      if (!mark.getClientRects().length || reduced.matches || document.hidden) return
      look(-0.9, 0.18)
      timer = window.setTimeout(() => {
        look(0.52, -0.32)
        timer = window.setTimeout(rest, 900)
      }, 530)
    }
    function follow(event: PointerEvent) {
      if (event.pointerType === 'touch' || reduced.matches) return
      const box = mark.getBoundingClientRect()
      const axis = (point: number, start: number, width: number) =>
        Math.max(-1, Math.min(1, ((point - start) / width - 0.5) * 2))
      look(axis(event.clientX, box.left, box.width), axis(event.clientY, box.top, box.height))
    }
    host.addEventListener('pointerenter', follow, { signal })
    host.addEventListener('pointermove', follow, { signal })
    host.addEventListener(
      'pointerleave',
      (e) => {
        if (e.pointerType !== 'touch') rest()
      },
      { signal },
    )
    host.addEventListener(
      'pointerdown',
      (e) => {
        if (e.pointerType === 'touch') hello()
      },
      { signal },
    )
    host.addEventListener('pointercancel', rest, { signal })
    host.addEventListener(
      'focus',
      () => {
        if (host.matches(':focus-visible')) look(0.55, -0.25)
      },
      { signal },
    )
    host.addEventListener('blur', rest, { signal })
    reduced.addEventListener('change', rest, { signal })
    document.addEventListener('visibilitychange', rest, { signal })
    window.addEventListener('blur', rest, { signal })
    if (allowGreeting.current && greet && !reduced.matches) timer = window.setTimeout(hello, 780)
    return () => {
      rest()
      controller.abort()
    }
  }, [greet, enabled])

  return (
    <span
      className="cat-peek"
      data-color={color}
      ref={ref}
      aria-hidden="true"
      style={{ '--cat-size': (size ?? 27) + 'px' } as React.CSSProperties}
    >
      <img alt="" width={size} src={catUrl(color)} draggable={false} />
      <svg viewBox="0 -2.5 44 44" fill="none" focusable="false">
        <g className="cat-perch">
          <ellipse cx="21" cy="36" rx="21" ry="4.8" fill="var(--set)" opacity=".23" />
          <path d="M5 36Q6 19 20 19T36 36Q22 40 5 36" fill="var(--eyes)" />
        </g>
        <g className="cat-lift">
          <g className="cat-turn">
            <use href={artwork + 'head'} className="cat-chin" />
            <use href={artwork + 'head'} />
            <g className="cat-face">
              <use href={artwork + 'visor'} />
              <g className="cat-gaze">
                <use href={artwork + 'eyes'} />
              </g>
            </g>
            <use href={artwork + 'headset'} className="cat-headset" />
          </g>
        </g>
        {[8, 33].map((x) => (
          <g key={x} transform={'translate(' + x + ' 36)'}>
            <g className="cat-paw">
              <path fill="var(--coat)" stroke="white" strokeWidth="1.2" d="M-6 0C-6-7 6-7 6 0C6 6-6 6-6 0Z" />
              <path stroke="var(--eyes)" strokeWidth="1.3" strokeLinecap="round" d="M-2 1V3M2 1V3" />
            </g>
          </g>
        ))}
      </svg>
    </span>
  )
}

// An accessory for the signed-in account only. The photo keeps its original
// crop and provides the button's accessible name.
export function CatAccessory() {
  const color = useContext(CatColorContext)
  return (
    <svg className="profile-ears" data-color={color} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path d="M.7 10A16.6 16.6 0 0 1 31.3 10" fill="none" stroke="var(--coat)" strokeWidth="2.4" />
      {[false, true].map((mirror) => (
        <g key={String(mirror)} transform={mirror ? 'translate(32) scale(-1 1)' : undefined}>
          <g className="profile-ear">
            <path
              fill="var(--coat)"
              stroke="var(--tip)"
              strokeWidth=".85"
              d="M.5 10Q-1.5 4 .1-5.5Q.5-7.6 2.7-6.6Q9.1-4 12.7.6Q4.8 2.7.5 10Z"
            />
            <path fill="#ffbeae" d="M2.3 4.2Q1.6.7 2.5-3.7Q6-2.1 8.1.5Q5 1.6 2.3 4.2Z" />
          </g>
        </g>
      ))}
      <g className="profile-headset" strokeLinecap="round">
        <path d="M31.3 13L34.5 6.4M31.7 17Q31.1 26.3 22 26.3" stroke="white" strokeWidth="3.3" fill="none" />
        <path
          d="M31.3 13L34.5 6.4M31.7 17Q31.1 26.3 22 26.3"
          stroke="var(--set)"
          strokeWidth="1.65"
          fill="none"
        />
        <circle cx="34.5" cy="6.4" r="1.8" fill="var(--tip)" stroke="white" strokeWidth=".9" />
        <rect
          x="28.9"
          y="10.6"
          width="6.4"
          height="8.6"
          rx="3"
          fill="var(--set)"
          stroke="white"
          strokeWidth="1.45"
        />
        <path d="M33.1 13.8v2.3" stroke="var(--tip)" strokeWidth="1.35" />
        <path d="M19.6 26.3h2.5" stroke="white" strokeWidth="4.75" />
        <path d="M19.6 26.3h2.5" stroke="var(--set)" strokeWidth="3" />
      </g>
    </svg>
  )
}
