import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react'
import {
  AudioLines,
  BrainCircuit,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Database,
  Layers3,
  Merge,
  Radio,
  Zap,
  TriangleAlert,
  Waypoints,
} from 'lucide-react'
import { GraphZoom } from './GraphZoom'
import { useT } from './i18n'
import './voice-graph.css'

export const voiceNodes = {
  input: ['语音接入', Radio, 'blue'],
  context: ['分层上下文', Layers3, 'blue'],
  reflex: ['反射层', Zap, 'orange'],
  planner: ['规划层', BrainCircuit, 'accent'],
  business: ['业务执行', Database, 'violet'],
  merge: ['回复汇合', Merge, 'blue'],
  output: ['语音输出', AudioLines, 'blue'],
} as const
export type VoiceNode = keyof typeof voiceNodes
export const voiceNodeKeys = Object.keys(voiceNodes) as VoiceNode[]
const states = {
  active: [CircleCheck, '已执行'],
  pending: [CirclePause, '处理中'],
  warn: [TriangleAlert, '降级'],
  failed: [CircleX, '异常'],
  skipped: [CircleDashed, '已跳过'],
  missing: [CircleDashed, '无记录'],
  stopped: [CirclePause, '已打断'],
  conditional: [Waypoints, '按需'],
  configured: [CircleCheck, '已配置'],
  disabled: [CircleDashed, '未启用'],
} as const
export type PathStatus = keyof typeof states
export type NodeInfo = {
  text: string
  note: string
  state: PathStatus
  title?: string
  // A classifier can finish without its acknowledgment reaching the merger.
  forwarded?: boolean
}
export type VoiceMap = Record<VoiceNode, NodeInfo>
export const pathStatus = (state: PathStatus) => states[state][1]
export const pathStatusIcon = (state: PathStatus) => states[state][0]
type Rect = { x: number; y: number; w: number; h: number }
type Connection = { from: VoiceNode; to: VoiceNode; path: string; lane: VoiceNode }

// Two layouts keep all labels at normal text size. Connectors terminate at
// measured card ports; zoom changes a single shared coordinate system.
function layout(width: number, direct: boolean) {
  const small = width < 790
  const middle = width / 2
  const pad = small ? 12 : 24
  const gap = small ? 26 : Math.min(64, width * 0.044)
  const w = (width - 2 * pad - 4 * gap) / 5
  const rect = (column: number, y: number, h = 100): Rect => ({ x: pad + column * (w + gap), y, w, h })
  const centered = (y: number, w: number, h = 68): Rect => ({ x: middle - w / 2, y, w, h })
  const short = Math.min(width - 2 * pad, 390)
  const half = (width - 2 * pad - gap) / 2
  const boxes: Record<VoiceNode, Rect> = small
    ? {
        input: centered(14, short),
        context: centered(102, short),
        reflex: { x: pad, y: 203, w: half, h: 88 },
        planner: { x: width - pad - half, y: 203, w: half, h: 88 },
        business: centered(318, Math.min(short * 0.65, 250)),
        merge: centered(414, short),
        output: centered(502, short),
      }
    : {
        input: rect(0, 88),
        context: rect(1, 88),
        reflex: rect(2, 24),
        planner: rect(2, 154),
        business: centered(280, Math.min(w * 2.12, 410), 64),
        merge: rect(3, 88),
        output: rect(4, 88),
      }
  const lines: Connection[] = []
  const cx = (r: Rect) => r.x + r.w / 2
  const cy = (r: Rect) => r.y + r.h / 2
  const bottom = (r: Rect) => r.y + r.h
  const end = (r: Rect) => r.x + r.w
  function connect(from: VoiceNode, to: VoiceNode, lane: VoiceNode, special?: string) {
    const a = boxes[from],
      b = boxes[to]
    const x = (end(a) + b.x) / 2,
      y = (bottom(a) + b.y) / 2
    const path = small
      ? `M${cx(a)} ${bottom(a)} C${cx(a)} ${y} ${cx(b)} ${y} ${cx(b)} ${b.y - 4}`
      : `M${end(a)} ${cy(a)} C${x} ${cy(a)} ${x} ${cy(b)} ${b.x - 4} ${cy(b)}`
    lines.push({ from, to, lane, path: special ?? path })
  }
  connect('input', 'context', 'context')
  const { context, merge, business } = boxes
  // On narrow screens the side lanes pass around the business node.
  for (const branch of ['reflex', 'planner'] as const) {
    connect('context', branch, branch)
    const b = boxes[branch]
    const x = branch === 'reflex' ? Math.min(cx(b), business.x - 10) : Math.max(cx(b), end(business) + 10)
    const port = middle + (x - middle) * 0.65
    connect(
      branch,
      'merge',
      branch,
      small ? `M${cx(b)} ${bottom(b)} Q${x} 303 ${x} 316 V386 Q${x} 403 ${port} 410` : undefined,
    )
  }
  const left = cx(context)
  const right = cx(merge)
  connect(
    'context',
    'business',
    'business',
    small ? undefined : `M${left} ${bottom(context)} V292 Q${left} 312 ${left + 20} 312 H${business.x - 4}`,
  )
  connect(
    'business',
    'merge',
    'business',
    small
      ? undefined
      : `M${end(business)} 312 H${right - 20} Q${right} 312 ${right} 292 V${bottom(merge) + 4}`,
  )
  if (direct)
    connect(
      'context',
      'merge',
      'merge',
      small
        ? `M${context.x} ${cy(context)} H5 V448 H${merge.x - 4}`
        : `M${left} ${context.y} V26 Q${left} 10 ${left + 16} 10 H${right - 16} Q${right} 10 ${right} 26 V${merge.y - 4}`,
    )
  connect('merge', 'output', 'output')
  return { boxes, lines, small, height: small ? 584 : 366 }
}

export function VoiceGraph({
  ref,
  nodes,
  selected,
  onSelect,
  label,
  direct = false,
}: {
  ref?: Ref<HTMLElement>
  nodes: VoiceMap
  selected: VoiceNode
  onSelect: (node: VoiceNode) => void
  label: string
  direct?: boolean
}) {
  const tr = useT()
  const root = useRef<HTMLDivElement>(null)
  const [width, resize] = useState(1000)
  const [zoom, setZoom] = useState(100)
  const prefix = useId()
  useLayoutEffect(() => {
    const element = root.current!
    function measure() {
      resize(Math.max(270, element.clientWidth))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const { boxes, lines, small, height } = layout(width, direct)
  const muted = (s: PathStatus) => ['disabled', 'missing', 'skipped'].includes(s)
  const reset = () => {
    setZoom(100)
    root.current?.scrollTo(0, 0)
  }
  return (
    <section ref={ref} className="vg" aria-label={tr(label)}>
      <div className="vg-tools">
        <b>
          <Waypoints size={16} />
          {tr(label)}
        </b>
        <div className="vg-legend">
          <span>
            <i />
            {tr('主路径')}
          </span>
          <span>
            <i />
            {tr('快速接话')}
          </span>
          <span>
            <i />
            {tr('按需或未采用')}
          </span>
        </div>
        <GraphZoom
          className="vg-zoom"
          value={zoom}
          reset={reset}
          zoomIn={zoom < 160 ? () => setZoom(zoom + 20) : undefined}
          zoomOut={zoom > 80 ? () => setZoom(zoom - 20) : undefined}
        />
      </div>
      <div className="vg-window graph-grid" ref={root}>
        <div className="vg-map" style={{ width, height, zoom: zoom / 100 }} data-small={small}>
          <svg width={width} height={height} aria-hidden="true">
            {lines.map(({ from, to, lane, path }, index) => {
              const state = nodes[lane].state
              const off =
                nodes[from].forwarded === false ||
                muted(state) ||
                muted(nodes[from].state) ||
                muted(nodes[to].state)
              const color = off
                ? 'var(--dim)'
                : state === 'failed'
                  ? 'var(--red)'
                  : 'var(--' + voiceNodes[lane][2] + ')'
              const arrow = prefix + '-arrow-' + index
              return (
                <g
                  key={from + '-' + to}
                  data-link={from + '-' + to}
                  data-off={off}
                  data-state={state}
                  color={color}
                >
                  <defs>
                    <marker id={arrow} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                      <path d="M0 0 L6 3 L0 6 L1.6 3Z" fill={color} />
                    </marker>
                  </defs>
                  <path className="vg-wire" d={path} markerEnd={'url(#' + arrow + ')'} />
                </g>
              )
            })}
          </svg>
          {voiceNodeKeys.map((key) => {
            const [title, Icon, color] = voiceNodes[key]
            const { state, text, note, title: custom } = nodes[key]
            const [Status, status] = states[state]
            const { x, y, w, h } = boxes[key]
            const style = {
              left: x,
              top: y,
              width: w,
              height: h,
              '--voice-color': 'var(--' + color + ')',
            } as CSSProperties
            return (
              <button
                type="button"
                key={key}
                className="vg-node"
                style={style}
                data-node={key}
                data-state={state}
                data-muted={muted(state)}
                data-wide={h < 80}
                aria-pressed={key === selected}
                onClick={() => onSelect(key)}
                title={[tr(custom ?? title), text, note, tr(status)].filter(Boolean).join(' · ')}
              >
                <span className="vg-name">
                  <Icon size={16} />
                  <strong>{tr(custom ?? title)}</strong>
                  <Status size={14} aria-label={tr(status)} />
                </span>
                <span className="vg-text">{text}</span>
                <span className="vg-note">{note || tr(status)}</span>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}
