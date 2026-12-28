import { useId } from 'react'
import './charts.css'
import './data-ring.css'

export type Tone = 'jade' | 'ocean' | 'amber' | 'iris' | 'rose' | 'sky' | 'slate'
export type Slice<Key extends string> = { key: Key; size: number; tone: Tone }
type Props<Key extends string> = {
  segments: Slice<Key>[]
  active?: Key
  point?: (key?: Key) => void
  choose?: (key: Key) => void
}

const turn = Math.PI * 2
function pointAt(radius: number, angle: number) {
  return [0.5 + radius * Math.sin(angle), 0.5 - radius * Math.cos(angle)].join(' ')
}

// Normalized coordinates keep stroke weight, gaps and corners proportional
// at every panel size. Don't let a small category vanish into the spacing.
function sector(start: number, end: number) {
  const inner = 0.308,
    outer = 0.454
  const gap = Math.min(0.028, (end - start) * 0.07)
  const a = start + gap,
    b = end - gap
  const radius = Math.min(0.019, ((b - a) * inner) / 4)
  const outside = radius / outer,
    inside = radius / inner
  const big = (angle: number) => Number(angle > Math.PI)
  return [
    'M',
    pointAt(outer - radius, a),
    'Q',
    pointAt(outer, a),
    pointAt(outer, a + outside),
    'A',
    outer,
    outer,
    0,
    big(b - a - 2 * outside),
    1,
    pointAt(outer, b - outside),
    'Q',
    pointAt(outer, b),
    pointAt(outer - radius, b),
    'L',
    pointAt(inner + radius, b),
    'Q',
    pointAt(inner, b),
    pointAt(inner, b - inside),
    'A',
    inner,
    inner,
    0,
    big(b - a - 2 * inside),
    0,
    pointAt(inner, a + inside),
    'Q',
    pointAt(inner, a),
    pointAt(inner + radius, a),
    'Z',
  ].join(' ')
}

// A separate angular gradient for each sector, not a page-wide fill sampled
// by several arcs. The adjacent legend provides the keyboard controls.
export function DataRing<Key extends string>({ segments, active, point, choose }: Props<Key>) {
  const prefix = useId()
  const total = segments.reduce((sum, part) => sum + part.size, 0)
  let used = 0
  return (
    <div
      className="data-ring"
      aria-hidden="true"
      data-empty={!total || undefined}
      onMouseLeave={() => point?.()}
    >
      {segments.map(({ key, size, tone }) => {
        if (!size) return null
        const start = (turn * used) / total
        used += size
        const end = (turn * used) / total
        const id = prefix + key
        const sweep = end - start + 'rad'
        return (
          <div key={key}>
            <svg width="0" height="0" focusable="false">
              <defs>
                <clipPath id={id} clipPathUnits="objectBoundingBox">
                  <path d={sector(start, end)} />
                </clipPath>
              </defs>
            </svg>
            <span
              data-chart-tone={tone}
              data-spot={active ? (active === key ? 'on' : 'off') : undefined}
              style={{
                clipPath: 'url(#' + id + ')',
                backgroundImage:
                  'conic-gradient(from ' +
                  start +
                  'rad, var(--tone-deep), var(--tone) ' +
                  (end - start) * 0.5 +
                  'rad, var(--tone-light) ' +
                  sweep +
                  ')',
              }}
              onMouseEnter={() => point?.(key)}
              onClick={choose ? () => choose(key) : undefined}
            />
          </div>
        )
      })}
    </div>
  )
}
