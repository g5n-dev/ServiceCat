import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  AudioLines,
  AudioWaveform,
  BrainCircuit,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  GitFork,
  Headset,
  MessageSquareText,
  MicVocal,
  PauseCircle,
  PhoneCall,
  Workflow,
  Wrench,
} from 'lucide-react'
import { coverage, stages, dependencies, focusPath, type Stage } from '../evidenceDag'
import type { MetricResult } from '../evidence'
import { judge, type RuleVersion } from '../evidenceRules'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import './evidence-dag.css'

const icons = {
  回复质检: CheckCheck,
  声学: AudioWaveform,
  语音活动: AudioLines,
  语音识别: MicVocal,
  IVR: PhoneCall,
  意图识别: BrainCircuit,
  执行: Wrench,
  生成: MessageSquareText,
  合成与播放: Headset,
  打断: PauseCircle,
  端到端: CheckCheck,
}
const english: Record<Stage, string> = {
  回复质检: 'Reply QA',
  声学: 'Audio',
  语音活动: 'Voice activity',
  语音识别: 'ASR',
  IVR: 'IVR',
  意图识别: 'Intent',
  执行: 'Execution',
  生成: 'Generation',
  合成与播放: 'Playback',
  打断: 'Interruption',
  端到端: 'End to end',
}
type Point = { x: number; y: number }
function graph(width: number) {
  const vertical = width < 790
  const w = vertical
    ? Math.min(152, Math.floor((width - 12) / 3))
    : Math.min(164, Math.floor((width - 6 * 22) / 7))
  const h = vertical ? 62 : 58,
    height = vertical ? h * 7 + 6 * 23 : 3 * h + 2 * 20
  const px = (width - w) / (vertical ? 2 : 6),
    py = (height - h) / (vertical ? 6 : 2)
  const nodes = new Map<string, Point>(
    stages.map(([k, step, lane]) => [
      k,
      { x: w / 2 + (vertical ? 1 + lane : step) * px, y: h / 2 + (vertical ? step : 1 + lane) * py },
    ]),
  )
  function connector(from: Stage, to: Stage) {
    const a = nodes.get(from)!,
      b = nodes.get(to)!
    if (from === '生成' && to === '回复质检') {
      if (vertical) {
        const middle = (a.y + b.y) / 2
        return (
          'M' + (a.x - w / 5) + ' ' + (a.y + h / 2) + ' V' + middle + ' H' + b.x + ' V' + (b.y - h / 2 - 3)
        )
      }
      const middle = (a.x + b.x) / 2
      return 'M' + (a.x + w / 2) + ' ' + (a.y - h / 4) + ' H' + middle + ' V' + b.y + ' H' + (b.x - w / 2 - 3)
    }
    if (a.x === b.x) {
      const dy = Math.sign(b.y - a.y)
      return 'M' + a.x + ' ' + (a.y + (dy * h) / 2) + ' V' + (b.y - dy * (h / 2 + 3))
    }
    if (a.y === b.y) {
      const dx = Math.sign(b.x - a.x)
      return 'M' + (a.x + (dx * w) / 2) + ' ' + a.y + ' H' + (b.x - dx * (w / 2 + 3))
    }
    const inCenter = vertical ? b.x === width / 2 : b.y === height / 2
    const alongX = vertical ? !inCenter : inCenter
    const dx = Math.sign(b.x - a.x),
      dy = Math.sign(b.y - a.y)
    // Route a branch out of the long side, with a rounded elbow that never
    // crosses another node. Entering branches reverse this orientation.
    const x1 = a.x + (from === '意图识别' && !vertical ? w / 4 : 0) + (alongX ? (dx * w) / 2 : 0),
      y1 = a.y + (from === '意图识别' && vertical ? h / 4 : 0) + (alongX ? 0 : (dy * h) / 2)
    const x2 = b.x - (to === '意图识别' && !vertical ? w / 4 : 0) - (alongX ? 0 : dx * (w / 2 + 3)),
      y2 = b.y - (to === '意图识别' && vertical ? h / 4 : 0) - (alongX ? dy * (h / 2 + 3) : 0)
    const r = Math.min(14, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2)
    return alongX
      ? 'M' +
          x1 +
          ' ' +
          y1 +
          ' H' +
          (x2 - dx * r) +
          ' Q' +
          x2 +
          ' ' +
          y1 +
          ' ' +
          x2 +
          ' ' +
          (y1 + dy * r) +
          ' V' +
          y2
      : 'M' +
          x1 +
          ' ' +
          y1 +
          ' V' +
          (y2 - dy * r) +
          ' Q' +
          x1 +
          ' ' +
          y2 +
          ' ' +
          (x1 + dx * r) +
          ' ' +
          y2 +
          ' H' +
          x2
  }
  return { w, h, nodes, connector, height, vertical }
}
export function EvidenceDag({
  metrics,
  selected,
  choose,
  rule,
  compare,
}: {
  metrics: MetricResult[]
  selected: string
  choose: (layer: string, missing: boolean) => void
  rule?: RuleVersion
  compare: boolean
}) {
  const tr = useT()
  const [fold, collapse] = useVisitState('ev.fold', false)
  const [hover, light] = useState('')
  const host = useRef<HTMLDivElement>(null)
  const [width, resize] = useState(0)
  const prefix = useId().replaceAll(':', '')
  useLayoutEffect(() => {
    const el = host.current
    if (!el) return
    const measure = () => resize(el.clientWidth)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [fold])
  const { w, h, height, nodes, connector, vertical } = graph(Math.max(width, 214))
  const buckets = coverage(metrics)
  const extra = [...buckets.keys()].filter((k) => !nodes.has(k))
  const path = focusPath(hover || selected)
  const verdict = rule && judge(rule.gates, metrics)
  const failed = new Set(
    rule?.gates.filter((_, i) => verdict?.results[i]?.status === 'fail').map((g) => g.layer),
  )
  const status = (k: string) => {
    const b = buckets.get(k)!
    return failed.has(k) ? 'bad' : b.paired ? 'paired' : b.available ? 'observed' : 'missing'
  }
  const node = (k: string, style?: CSSProperties) => {
    const b = buckets.get(k)!
    const Icon = nodes.has(k) ? icons[k as Stage] : Workflow
    const label = nodes.has(k) && document.documentElement.lang === 'en' ? english[k as Stage] : k
    const description =
      tr('可测指标') +
      ' ' +
      b.available +
      '/' +
      b.count +
      (compare ? ' · ' + tr('可配对') + ' ' + b.paired : '')
    return (
      <button
        key={k}
        type="button"
        className="ev-node"
        style={style}
        data-stage={k}
        data-status={status(k)}
        data-muted={!path(k)}
        aria-pressed={selected === k}
        aria-label={tr(k) + ' · ' + description}
        title={tr(k) + ' · ' + description + (failed.has(k) ? ' · ' + tr('规则未通过') : '')}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse') light(k)
        }}
        onPointerLeave={() => light('')}
        onFocus={() => light(k)}
        onBlur={() => light('')}
        onClick={() => {
          light('')
          choose(k === selected ? '' : k, k !== selected && !b.available)
        }}
      >
        <strong>
          <Icon size={14} />
          <span>{label}</span>
        </strong>
        <small>
          {failed.has(k) && '! '}
          {b.available ? b.available + ' / ' + b.count + ' ' + tr('可测') : tr('缺少数据')}
        </small>
      </button>
    )
  }
  return (
    <div className="ev-graph">
      <div className="ev-graph-head">
        <button onClick={() => collapse(!fold)} aria-expanded={!fold}>
          <GitFork size={16} />
          {tr('评测链路')}
          {fold ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
        <div className="ev-legend">
          {compare && <span data-status="paired">{tr('可配对')}</span>}
          <span data-status="observed">{tr('有观测')}</span>
          <span data-status="missing">{tr('缺少数据')}</span>
          {!!failed.size && <span data-status="bad">{tr('规则未通过')}</span>}
        </div>
        <small>{tr('箭头表示评测层依赖，点击节点筛选指标。')}</small>
      </div>
      {!fold && (
        <>
          <div ref={host} className="ev-graph-canvas graph-grid" style={{ height }} data-vertical={vertical}>
            {width > 0 && (
              <>
                <svg aria-hidden="true" width="100%" height={height}>
                  <defs>
                    {['base', 'active'].map((c) => (
                      <marker
                        id={prefix + c}
                        key={c}
                        markerUnits="userSpaceOnUse"
                        markerWidth="7"
                        markerHeight="8"
                        refX="6"
                        refY="4"
                        orient="auto"
                      >
                        <path
                          d="M0 0 L7 4 L0 8 Z"
                          fill={c === 'base' ? 'var(--graph-edge)' : 'var(--accent)'}
                        />
                      </marker>
                    ))}
                  </defs>
                  {dependencies.map(([a, b]) => {
                    const connected = path(a, b)
                    const active = connected && !!(hover || selected)
                    return (
                      <path
                        key={a + b}
                        data-from={a}
                        data-to={b}
                        d={connector(a, b)}
                        strokeWidth={active ? 2 : 1.4}
                        stroke={active ? 'var(--accent)' : 'var(--graph-edge)'}
                        opacity={connected ? 1 : 0.25}
                        fill="none"
                        markerEnd={'url(#' + prefix + (active ? 'active' : 'base') + ')'}
                      />
                    )
                  })}
                </svg>
                {stages.map(([k]) => {
                  const p = nodes.get(k)!
                  return node(k, { top: p.y - h / 2, left: p.x - w / 2, width: w, height: h })
                })}
              </>
            )}
          </div>
          {!!extra.length && (
            <div className="ev-graph-extra">
              <span>{tr('独立观测层')}</span>
              {extra.map((k) => node(k))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
