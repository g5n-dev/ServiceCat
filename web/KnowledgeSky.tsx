import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Building2,
  CircleDot,
  Crosshair,
  FolderOpen,
  FileText,
  GitBranch,
  Layers,
  Package,
  ShieldCheck,
  Tag,
  Zap,
  ArrowRight,
} from 'lucide-react'
import type { OntologyNode as Node } from '../ontology'
import { GraphZoom } from './GraphZoom'
import { useT } from './i18n'
import { KnowledgeNebula } from './KnowledgeNebula'
import { sky, type Network } from './knowledgeLayout'
import { edgeLabels as rel, ontologyLabels as names } from './ontologyLabels'

const symbol = {
  document: FileText,
  category: FolderOpen,
  keyword: Tag,
  intent: Crosshair,
  capability: Zap,
  concept: CircleDot,
  product: Package,
  process: GitBranch,
  policy: ShieldCheck,
  organization: Building2,
}
export const tone = (n: Node) =>
  (
    ({
      document: 'var(--accent)',
      category: 'var(--orange)',
      keyword: 'var(--blue)',
      intent: 'var(--violet)',
      capability: 'var(--secondary)',
    }) as Record<string, string>
  )[n.type] || 'var(--muted)'
// Preview only points and paths that are already drawn. Pointer movement
// must not cause React to traverse the full entity index or rebuild the chart.
export function preview(body: Element, source?: EventTarget | null) {
  const id =
    source instanceof Element
      ? (source.closest('[data-ks-node]')?.getAttribute('data-ks-node') ?? null)
      : null
  if (id === body.getAttribute('data-preview')) return
  for (const item of body.querySelectorAll('[data-highlight]')) item.removeAttribute('data-highlight')
  for (const item of body.querySelectorAll('[data-branch]')) item.removeAttribute('data-branch')
  if (!id) {
    body.removeAttribute('data-preview')
    return
  }
  body.setAttribute('data-preview', id)
  for (const item of body.querySelectorAll(`[data-ks-node="${CSS.escape(id)}"]`))
    item.setAttribute('data-highlight', '')
  const parent = body.querySelector('.ks-path[data-highlight]')?.getAttribute('data-parent')
  if (parent)
    body.querySelector(`.ks-path[data-ks-node="${CSS.escape(parent)}"]`)?.setAttribute('data-branch', '')
}

const burst = Array.from({ length: 12 }, (_, i) => {
  const angle = (i * Math.PI) / 6
  return { x: Math.cos(angle) * 32, y: Math.sin(angle) * 32 }
})
type Point = { x: number; y: number }

export function Constellation({
  network,
  focus,
  choose,
}: {
  network: Network
  focus: Node
  choose: (id: string) => void
}) {
  const tr = useT()
  const box = useRef<HTMLDivElement>(null)
  const [[w, h], size] = useState([700, 530])
  const [percent, scale] = useState(100)
  const [oneHop, limit] = useState(false)
  const pan = useRef<SVGGElement>(null)
  const drag = useRef<(Point & { id: number }) | null>(null)
  const offset = useRef<Point>({ x: 0, y: 0 })
  const canDrag = percent > 100
  // Keep drag off the React render path. At 100% scroll belongs to the page.
  function move(x: number, y: number, z = percent) {
    const clamp = (v: number, d: number) => {
      const edge = Math.max(0, ((z - 100) * d) / 200)
      return Math.min(edge, Math.max(-edge, v))
    }
    offset.current = { x: clamp(x, w), y: clamp(y, h) }
    pan.current?.setAttribute('transform', 'translate(' + offset.current.x + ' ' + offset.current.y + ')')
  }
  function zoom(z: number) {
    move(offset.current.x, offset.current.y, z)
    scale(z)
  }
  useLayoutEffect(() => {
    move(0, 0)
    scale(100)
    drag.current = null
  }, [focus.id, oneHop, w, h])
  useEffect(() => {
    const watcher = new ResizeObserver(([e]) =>
      size([Math.max(220, e.contentRect.width), Math.max(300, e.contentRect.height)]),
    )
    watcher.observe(box.current!)
    return () => watcher.disconnect()
  }, [])
  const both = useMemo(() => sky(network, focus, w, h), [network, focus, w, h])
  const chart = useMemo(() => (oneHop ? sky(network, focus, w, h, true) : both), [oneHop, both])
  const direct = chart.points.filter((n) => n.level === 1).length
  const more = both.points.some((n) => n.level === 2)
  const scope = tr('直接关联') + ' · ' + (direct < chart.count ? direct + ' / ' + chart.count : chart.count)
  function select(id: string) {
    zoom(100)
    choose(id)
  }
  return (
    <div className="ks-space graph-grid" ref={box}>
      <KnowledgeNebula w={w} h={h} />
      <div className="ks-scope" title={scope}>
        <Layers size={14} aria-hidden />
        {scope}
      </div>
      <GraphZoom
        className="ks-zoom"
        value={percent}
        zoomOut={percent <= 80 ? undefined : () => zoom(percent - 20)}
        zoomIn={percent >= 160 ? undefined : () => zoom(percent + 20)}
        reset={() => zoom(100)}
      />
      <svg
        className="ks-map"
        width="100%"
        height="100%"
        aria-label={tr('知识本体关系图')}
        role="group"
        data-pan={canDrag || undefined}
        tabIndex={canDrag ? 0 : undefined}
        onPointerDown={(e) => {
          if (
            !canDrag ||
            e.button !== 0 ||
            !e.isPrimary ||
            (e.target instanceof Element && e.target.closest('.ks-star'))
          )
            return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, x: e.clientX - offset.current.x, y: e.clientY - offset.current.y }
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (start?.id === e.pointerId) move(e.clientX - start.x, e.clientY - start.y)
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
        onKeyDown={(e) => {
          if (!canDrag || e.altKey || e.ctrlKey || e.metaKey) return
          const { x, y } = offset.current
          if (e.key === 'ArrowLeft') move(x + 42, y)
          else if (e.key === 'ArrowRight') move(x - 42, y)
          else if (e.key === 'ArrowUp') move(x, y + 42)
          else if (e.key === 'ArrowDown') move(x, y - 42)
          else if (e.key === 'Home') zoom(100)
          else return
          e.preventDefault()
        }}
      >
        <defs>
          <marker
            id="ks-tip"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path fill="var(--graph-edge)" d="M0,0 L10,5 L0,10Z" />
          </marker>
        </defs>
        <g className="ks-pan" ref={pan}>
          <g
            className="ks-sky"
            transform={
              'translate(' +
              w / 2 +
              ' ' +
              h / 2 +
              ') scale(' +
              percent / 100 +
              ') translate(' +
              -w / 2 +
              ' ' +
              -h / 2 +
              ')'
            }
          >
            {chart.lines.map(({ edge, d, target, parent }) => (
              <g key={edge.id}>
                <path
                  data-ks-node={target}
                  data-parent={parent}
                  className="ks-path"
                  pathLength={1}
                  d={d}
                  fill="none"
                  stroke={parent ? 'var(--graph-edge)' : 'var(--accent)'}
                  strokeWidth={parent ? 1 : 1.25}
                  strokeDasharray={parent ? '0.035 0.024' : undefined}
                  opacity={parent ? 0.82 : 0.7}
                  markerEnd="url(#ks-tip)"
                />
                <path
                  className="ks-comet"
                  pathLength={1}
                  fill="none"
                  stroke="var(--panel)"
                  strokeWidth={2}
                  d={d}
                />
              </g>
            ))}
            {chart.points.map(({ node: n, x, y, r, level }) => {
              const Icon = symbol[n.type]
              const label = chart.labels.get(n.id)
              const icon = level === 0 ? 21 : Math.round(r * 1.08)
              const review = network.review.get(n.id)
              return (
                <g
                  key={n.id}
                  transform={'translate(' + x + ' ' + y + ')'}
                  role="button"
                  tabIndex={0}
                  aria-label={tr(names[n.type]) + ' · ' + n.name}
                  aria-pressed={!level}
                  className="ks-star"
                  data-ks-node={level ? n.id : undefined}
                  data-depth={level}
                  color={tone(n)}
                  onClick={() => select(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      select(n.id)
                    }
                  }}
                >
                  <title>{tr(names[n.type]) + ' · ' + n.name + (review ? ' · ' + tr(review) : '')}</title>
                  <circle className="ks-halo" r={r + (level ? 6 : 14)} fill="currentColor" />
                  <circle className="ks-rim" r={r + (level ? 4 : 7)} fill="none" stroke="currentColor" />
                  <circle className="ks-core" r={r} fill="currentColor" />
                  {level !== 2 && (
                    <Icon
                      aria-hidden
                      x={-icon / 2}
                      y={-icon / 2}
                      size={icon}
                      color={level ? 'currentColor' : 'var(--panel)'}
                      strokeWidth={level ? 2.2 : 1.85}
                    />
                  )}
                  {!level && (
                    <>
                      <circle className="ks-wave" r={r + 7} fill="none" stroke="currentColor" />
                      <g className="ks-burst" fill="currentColor">
                        {burst.map(({ x, y }, i) => (
                          <circle key={i} cx={x} cy={y} r={i % 2 ? 1 : 1.6} />
                        ))}
                      </g>
                    </>
                  )}
                  {review && (
                    <circle
                      cx={r * 0.78}
                      cy={-r * 0.78}
                      r={4}
                      fill="var(--orange)"
                      stroke="var(--panel)"
                      strokeWidth={1.6}
                    />
                  )}
                  <circle r={Math.max(20, r + 4)} fill="transparent" />
                  {label && (
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      x={label.x}
                      y={label.y}
                      fontSize={label.size}
                      fontWeight={level ? 560 : 700}
                      fill={level === 2 ? 'var(--secondary)' : 'var(--text)'}
                    >
                      {label.text}
                    </text>
                  )}
                </g>
              )
            })}
          </g>
        </g>
      </svg>
      <div className="ks-footer">
        <div className="ks-legend">
          {canDrag ? (
            <span>{tr('拖动画布或用方向键平移')}</span>
          ) : (
            [...new Map(chart.points.map(({ node: n }) => [tone(n), n])).values()].map((n) => (
              <span key={n.type}>
                <i style={{ background: tone(n) }} />
                {tr(n.source === 'manual' ? '人工维护' : names[n.type])}
              </span>
            ))
          )}
        </div>
        {more && (
          <button type="button" className="ks-hops" aria-pressed={oneHop} onClick={() => limit(!oneHop)}>
            {tr('仅直接关联')}
          </button>
        )}
        {chart.lines.map(({ edge, target }) => (
          <div key={edge.id} className="ks-connection" aria-hidden data-ks-node={target}>
            <span className="ellipsis">{network.byId.get(edge.from)!.name}</span>
            <b>{tr(rel[edge.type])}</b>
            <ArrowRight size={14} />
            <span className="ellipsis">{network.byId.get(edge.to)!.name}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
