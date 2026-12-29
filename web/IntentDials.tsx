import {
  ChevronDown,
  ChevronUp,
  LockKeyhole,
  ScanLine,
  RotateCcw,
  Workflow,
  ListFilter,
  StepForward,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { State } from '../shared'
import type { Change } from './dialogueTimeline'
import type { PathPoint } from './intentPath'
import { slotLabel } from './dialogueEntities'
import { slotValue } from './SignalValues'
import { useSignalMotion } from './Preferences'
import { useT } from './i18n'
import './intent-dials.css'

// Keep the centre lock upright. Only the two intermeshing wheels rotate.
function outline(teeth: number, r: number) {
  const points: string[] = []
  for (let i = 0; i < teeth; i++) {
    for (const [phase, size] of [
      [0.04, 0.82],
      [0.22, 0.82],
      [0.32, 1],
      [0.64, 1],
      [0.74, 0.82],
      [0.93, 0.82],
    ]) {
      const a = ((i + phase) * Math.PI * 2) / teeth
      points.push((r * size * Math.cos(a)).toFixed(2) + ',' + (r * size * Math.sin(a)).toFixed(2))
    }
  }
  return points.join(' ')
}
const large = outline(12, 15.4),
  small = outline(8, 8.2)
export function IntentGear({
  locked,
  run,
  phase,
  pending,
}: {
  locked: boolean
  pending?: boolean
  run?: string
  phase?: 'lock' | 'hold' | 'shift' | 'advance'
}) {
  const tr = useT()
  const Glyph = locked ? LockKeyhole : ScanLine
  const name = tr(locked ? '意图已锁定' : pending ? '意图预判' : '意图未锁定')
  const enabled = useSignalMotion()
  const [finished, finish] = useState<string>()
  const lastRun = useRef(run)
  useLayoutEffect(() => {
    if (!enabled) finish(run)
    else if (lastRun.current !== run) finish(undefined)
    lastRun.current = run
  }, [run, enabled])
  return (
    <span
      className="ig-gear"
      role="img"
      aria-label={name}
      title={locked ? tr('锁定的是本轮意图，审批和执行以回执为准。') : name}
      data-phase={phase ?? (locked ? 'lock' : 'advance')}
      data-locked={locked}
    >
      <svg
        aria-hidden
        key={run}
        data-spin={enabled && run && finished !== run ? true : undefined}
        onAnimationEnd={(e) => {
          if (e.animationName === 'ig-drive') finish(run)
        }}
        viewBox="0 0 48 40"
        width="48"
        height="40"
      >
        <g className="ig-rack">
          <path
            d="M5 37 H35"
            stroke="currentColor"
            strokeOpacity=".33"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M6 35.4 H34"
            stroke="currentColor"
            strokeOpacity=".54"
            strokeWidth="2.1"
            strokeDasharray="2.7 4.9"
          />
        </g>
        <g className="ig-pair">
          <g transform="translate(19 19)">
            <polygon
              className="ig-main"
              points={large}
              fill="currentColor"
              stroke="currentColor"
              strokeLinejoin="round"
              strokeWidth=".8"
            />
            <circle r="10.6" fill="var(--panel)" />
            <Glyph x={-6.7} y={-6.7} size={13.4} strokeWidth={2.3} className="ig-lock" />
          </g>
          <g transform="translate(38.4 28.1)">
            <polygon
              className="ig-small"
              points={small}
              fill="currentColor"
              stroke="currentColor"
              strokeLinejoin="round"
              strokeWidth=".6"
            />
            <circle r="3" fill="var(--panel)" />
          </g>
        </g>
      </svg>
    </span>
  )
}

type Translate = (s: string) => string
export function pathTitle(point: PathPoint, state: State, tr: Translate) {
  return (
    point.title ||
    (point.capabilityId &&
      (state.capabilities.find((c) => c.id === point.capabilityId)?.name ?? point.capabilityId)) ||
    tr(point.label)
  )
}
export type WheelItem = {
  key: string
  label: string
  value: string
  tag?: string
  before?: string
  change?: Change['kind']
  nodeId?: string
  field?: string
  capabilityId?: string
  raw?: string
  dispatchId?: string
}
export function pathItem(p: PathPoint, state: State, tr: Translate): WheelItem {
  const tag = p.branch
    ? [p.field && tr(slotLabel(p.field)), tr(p.branch === 'yes' ? '是' : '否')].filter(Boolean).join(' · ')
    : p.requiresApproval
      ? tr('需审批')
      : undefined
  return {
    key: p.key,
    label: tr(p.label),
    value: pathTitle(p, state, tr),
    tag,
    nodeId: p.nodeId,
    capabilityId: p.capabilityId,
    dispatchId: p.dispatchId,
    field: p.field,
  }
}
export function slotItem(c: Change, key: string, tr: Translate): WheelItem {
  const { name, kind, after, before } = c
  return {
    key,
    field: name,
    raw: typeof after === 'string' ? after : undefined,
    label: tr(slotLabel(name)),
    value: after === undefined ? tr(kind) : slotValue(after, tr),
    tag: after === undefined ? undefined : tr(kind),
    change: kind,
    before: before !== undefined && before !== after ? slotValue(before, tr) : undefined,
  }
}

type Position = { batch: string; index: number; direction: number; play: boolean; hold?: boolean }
type WheelProps = {
  kind: 'flow' | 'slots'
  items: WheelItem[]
  live?: boolean
  // A replay can seek to the exact step instead of running an independent timer.
  active?: number
  onPick?: (item: WheelItem) => void
  onManual?: (item: WheelItem) => void
  cursor?: string
  onMove?: (key: string) => void
  onDisplay?: (key: string | undefined) => void
  tested?: string
  preferred?: string
  fields?: Record<string, string>
  flowName?: string
}
export function SignalWheel({
  kind,
  items: source,
  live,
  active,
  onPick,
  onManual,
  cursor,
  onMove,
  onDisplay,
  tested,
  preferred,
  fields,
  flowName,
}: WheelProps) {
  const tr = useT()
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const enabled = useSignalMotion()
  const field = tested ? source.findLast((item) => item.field === tested) : undefined
  const items =
    tested &&
    (!field ||
      field.change === '已移除' ||
      (fields && !Object.hasOwn(fields, tested) && field.change !== '待补充'))
      ? [...source, slotItem({ name: tested, kind: '未提供' }, 'missing/' + tested, tr)]
      : source
  const end = items.length - 1
  const focus =
    tested ||
    (preferred &&
    source.at(-1)?.field !== preferred &&
    source.some((row) => row.field === preferred && row.raw)
      ? preferred
      : undefined)
  const target = focus ? items.findLastIndex((item) => item.field === focus) : end
  const returnLabel = tr(tested ? '回到当前条件' : '回到关联槽位')
  const batch =
    items.length +
    '#' +
    (items[end]?.key ?? '') +
    (tested ? '@' + tested : focus ? '~' + focus : '') +
    (cursor ? '/' + cursor : '')
  const old = useRef<{ key: string; value: string; index: number } | undefined>(undefined)
  const [position, setPosition] = useState<Position>(() => ({
    batch,
    index: target,
    direction: 1,
    play: false,
  }))
  const [rotation, rotate] = useState<{ key: string; value: string; direction: number }>()
  const flow = kind === 'flow'
  const title = tr(flow ? '调用流程' : '槽位轨迹')
  // Resolve a batch before painting it. Never flash the last receipt as
  // the departing slide while starting a new flow. Keep paused rows pinned
  // if the same call receives further evidence.
  let saved = position
  if (batch !== position.batch || (position.play && !enabled)) {
    const prior = old.current?.key
    const at = prior ? items.findIndex((row) => row.key === prior) : -1
    const paused = position.hold && at >= 0 && !tested
    const start = at < 0 ? 0 : position.play ? at : at + 1
    const follow = enabled && live && !paused && !focus && !document.hidden
    const from = paused ? at : follow ? Math.min(end, Math.max(start, end - 7)) : target
    saved = { batch, index: from, direction: at > from ? -1 : 1, play: !!follow && from < end, hold: paused }
  }
  const index = active ?? saved.index
  const playing = saved.play && enabled && index < end
  const current = items[index]
  useLayoutEffect(() => {
    if (saved !== position) setPosition(saved)
    onDisplay?.(current?.key)
    const prior = old.current
    old.current = current
      ? { key: current.key, value: current.value, index }
      : { key: '', value: '', index: -1 }
    if (!current || !enabled) {
      rotate(undefined)
      return
    }
    if (prior?.key === current.key || (!prior && active === undefined)) return
    const direction = active !== undefined && prior && index < prior.index ? -1 : saved.direction
    rotate({ key: current.key, value: prior?.value ?? '', direction })
    onMove?.(current.key)
  }, [current?.key, current?.value, index, batch, enabled])
  useEffect(() => {
    if (!rotation) return
    const timer = setTimeout(() => rotate(undefined), 620)
    return () => clearTimeout(timer)
  }, [rotation])
  useEffect(() => {
    if (!playing) return
    const finish = () => setPosition({ batch, index: end, direction: 1, play: false })
    const timer = setTimeout(
      () => setPosition({ batch, index: index + 1, direction: 1, play: index + 1 < end }),
      680,
    )
    const hide = () => {
      if (document.hidden) finish()
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [batch, index, end, playing])
  function go(to: number) {
    if (!items[to]) return
    onManual?.(items[to])
    if (onPick) onPick(items[to])
    else
      setPosition({
        batch,
        index: to,
        direction: to < index ? -1 : 1,
        play: false,
        hold: !!live && !tested && to < end,
      })
  }
  if (!current) return null
  const movement = rotation?.key === current.key && enabled ? rotation : undefined
  const Icon = flow ? Workflow : ListFilter
  const details = [current.label, current.value, current.tag].filter(Boolean).join(' · ')
  return (
    <div
      className="ig-wheel"
      data-kind={kind}
      role="group"
      aria-label={title}
      data-playing={playing || undefined}
      data-index={index + 1}
      data-node={current.nodeId}
      data-tested={tested && index === target ? tested : undefined}
      data-preferred={!tested && index === target ? focus : undefined}
      onKeyDown={(e) => {
        if (e.altKey || e.metaKey || e.ctrlKey) return
        const target =
          e.key === 'ArrowUp'
            ? index - 1
            : e.key === 'ArrowDown'
              ? index + 1
              : e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? end
                  : undefined
        if (target === undefined) return
        e.preventDefault()
        e.stopPropagation()
        go(target)
      }}
    >
      <div className="ig-caption">
        <Icon size={13} aria-hidden />
        <span className="ig-caption-name ellipsis" title={flowName || title}>
          {flowName || title}
        </span>
        {tested && index === target && <strong className="ig-check">{tr('当前条件')}</strong>}
        {tested && index !== target && <strong className="ig-check">{tr('查看记录')}</strong>}
        {end > 0 && (
          <>
            <span className="ig-count">
              {index + 1} / {end + 1}
            </span>
            <div className="ig-ticks" aria-hidden>
              {items.length <= 12 ? (
                items.map((item, n) => <i key={item.key} data-lit={n <= index} />)
              ) : (
                <i style={{ flexBasis: ((index + 1) * 100) / items.length + '%' }} data-lit />
              )}
            </div>
            {focus && index !== target && (
              <button type="button" title={returnLabel} aria-label={returnLabel} onClick={() => go(target)}>
                <StepForward size={14} />
              </button>
            )}
            {live && !playing && index < end && !focus && (
              <button
                type="button"
                title={tr('回到最新')}
                aria-label={tr('回到最新')}
                onClick={() => go(end)}
              >
                <StepForward size={14} />
              </button>
            )}
            {live && !playing && index === end && !focus && enabled && (
              <button
                type="button"
                title={tr('重新演示')}
                aria-label={tr('重新演示')}
                onClick={() => setPosition({ batch, index: 0, direction: -1, play: true })}
              >
                <RotateCcw size={13} />
              </button>
            )}
            {playing && (
              <button type="button" className="ig-stop" onClick={() => go(index)}>
                {tr('暂停')}
              </button>
            )}
          </>
        )}
      </div>
      <div className="ig-well">
        <div
          className="ig-window"
          tabIndex={end > 0 ? 0 : undefined}
          title={details}
          aria-label={end > 0 ? tr('上下方向键或左右滑动切换') : undefined}
          onPointerDown={(e) => {
            if (end === 0 || !e.isPrimary || e.button !== 0) return
            touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onLostPointerCapture={() => {
            touch.current = null
          }}
          onPointerUp={(e) => {
            const start = touch.current
            if (!start || start.id !== e.pointerId) return
            touch.current = null
            const dx = e.clientX - start.x,
              dy = e.clientY - start.y
            const d = Math.abs(dx) >= Math.abs(dy) ? dx : dy
            if (Math.abs(d) >= 23) go(index + (d > 0 ? -1 : 1))
          }}
        >
          <div
            className="ig-paper"
            key={current.key}
            data-change={current.change}
            data-bound={
              !flow && current.field && current.raw && fields?.[current.field] === current.raw
                ? current.field
                : undefined
            }
            data-spin={movement ? (movement.direction < 0 ? 'up' : 'down') : undefined}
          >
            <small>{current.label}</small>
            {current.tag && <em>{current.tag}</em>}
            <b>
              {current.before && <s>{current.before}</s>}
              {current.value}
            </b>
          </div>
          {movement?.value && (
            <i
              key={'from/' + current.key}
              className="ig-leaving"
              aria-hidden
              data-spin={movement.direction < 0 ? 'up' : 'down'}
              data-value={movement.value}
            />
          )}
        </div>
        {end > 0 && (
          <div className="ig-nav">
            <button
              type="button"
              aria-label={tr(flow ? '上一流程节点' : '上一槽位记录')}
              disabled={!index}
              onClick={() => go(index - 1)}
            >
              <ChevronUp size={15} />
            </button>
            <button
              type="button"
              aria-label={tr(flow ? '下一流程节点' : '下一槽位记录')}
              disabled={index >= end}
              onClick={() => go(index + 1)}
            >
              <ChevronDown size={15} />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
