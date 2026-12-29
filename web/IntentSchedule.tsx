import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  CirclePlay,
  ArrowRight,
  ChevronRight,
  ChevronsUpDown,
  ChevronsDownUp,
  GitFork,
  LockKeyhole,
  CircleMinus,
  Check,
  CircleAlert,
  CornerDownRight,
} from 'lucide-react'
import { mentionRange } from './dialogueEntities'
import type { Message, State } from '../shared'
import { useT } from './i18n'
import { statuses } from './ui'
import { useSignalMotion } from './Preferences'
import { displayReading } from './SignalValues'
import { reading } from './intentReading'
import type { Step } from './dialogueTimeline'
import { intentSchedule, waitReason, type Schedule, type Scheduled } from './scheduleEvidence'
import './intent-schedule.css'

export { liveSchedules } from './scheduleEvidence'

const progress: Record<string, string> = {
  dependent: '等待前置',
  unavailable: '前置未通过',
  verified: '已核实',
  withdrawal: '撤回待核实',
  approved: '审批通过',
}
function stateIcon(status: string) {
  if (status === 'completed') return Check
  if (['withdrawal', 'failed', 'unavailable', 'blocked', 'uncertain'].includes(status)) return CircleAlert
  if (status === 'waiting_approval') return LockKeyhole
  if (status === 'dependent') return CornerDownRight
}

// Preserve focus when the operator switches between the plan and actual
// starts. Reorder the existing rows without changing the transcript scroll.
function useOrderMotion(rows: Scheduled[], selected?: string) {
  const motion = useSignalMotion()
  const list = useRef<HTMLDivElement>(null)
  const previous = useRef(new Map<string, { y: number; status: string }>())
  const choice = useRef<string | undefined>(undefined)
  const layout = rows.map((r) => [r.intent.id, r.status, r.dispatch?.order].join('/')).join(';')
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    const elements = Array.from(box.querySelectorAll<HTMLButtonElement>('.iq-row'))
    const current = new Map<string, { y: number; status: string }>()
    const animations: Animation[] = []
    const measurements = elements.map((node) => ({ node, y: node.offsetTop, h: node.offsetHeight }))
    for (const [index, { node, y, h }] of measurements.entries()) {
      const { intent, status } = rows[index]
      current.set(intent.id, { y, status })
      const before = previous.current.get(intent.id)
      if (motion && before && before.y !== y)
        animations.push(
          node.animate(
            [{ transform: 'translateY(' + (before.y - y) + 'px)' }, { transform: 'translateY(0)' }],
            { duration: 320, easing: 'cubic-bezier(.2,.75,.2,1)', id: 'schedule-order' },
          ),
        )
      if (motion && before && before.status !== status) {
        const flag = node.querySelector('.iq-status')!
        animations.push(
          flag.animate(
            [
              { opacity: 0.4, transform: 'translateY(5px)' },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            { duration: 320, easing: 'ease-out', id: 'schedule-state' },
          ),
        )
      }
      if (
        selected === intent.id &&
        (choice.current !== selected || before?.y !== y) &&
        (y < box.scrollTop || y + h > box.scrollTop + box.clientHeight)
      )
        box.scrollTop = Math.max(0, y - (box.clientHeight - h) / 2)
    }
    choice.current = selected
    previous.current = current
    return () => animations.forEach((a) => a.cancel())
  }, [layout, selected, motion])
  return list
}

export function CompletedSchedule({
  state,
  schedule,
  turn,
  replay,
  children,
}: {
  state: State
  schedule: Schedule
  turn: number
  replay: () => void
  children: ReactNode
}) {
  const tr = useT()
  const [open, set] = useState(false)
  const label = tr(open ? '收起第 {n} 轮调度' : '展开第 {n} 轮调度').replace('{n}', String(turn))
  const summary = tr('{n} 项已完成').replace('{n}', String(schedule.rows.length))
  const names = schedule.rows.map((row) => displayReading(reading(row.intent), state, tr)).join(' · ')
  return (
    <>
      <div className="iq-history">
        <button
          type="button"
          onClick={() => set(!open)}
          aria-label={label}
          aria-expanded={open}
          title={names}
        >
          <ChevronRight size={13} aria-hidden />
          <b>{summary}</b>
          <span className="ellipsis">{names}</span>
        </button>
        {!open && (
          <button type="button" onClick={replay} aria-label={tr('回放本轮')} title={tr('回放本轮')}>
            <CirclePlay size={16} aria-hidden />
          </button>
        )}
      </div>
      {open && children}
    </>
  )
}

export function IntentSchedule({
  schedule,
  input,
  selected,
  state,
  inspect,
  replay,
  locate,
  here,
  full,
}: {
  schedule: Schedule
  input: Message
  selected?: string
  state: State
  inspect: (row: Scheduled, dispatch: boolean) => void
  replay?: () => void
  locate: (key: string) => void
  here?: string
  full?: boolean
}) {
  const tr = useT()
  const [expanded, expand] = useState(false)
  const [order, sort] = useState<'plan' | 'mention' | 'dispatch'>('plan')
  const { ranked, incomplete } = schedule
  // Offer a third view only when every visible item has its own literal
  // source, and the transcript order actually differs from the plan.
  const spoken = useMemo(() => {
    if (schedule.rows.length < 2) return
    const sources = schedule.rows.map((row) => ({ row, range: mentionRange(input, row.intent.id) }))
    if (!sources.every((s) => s.range && s.row.intent.messageId === input.id)) return
    sources.sort((a, b) => a.range![0] - b.range![0])
    if (
      !sources.some((s, i) => s.row !== schedule.rows[i]) ||
      sources.some((s, i) => i && sources[i - 1].range![1] > s.range![0])
    )
      return
    return sources.map((s) => s.row)
  }, [schedule, input])
  const actual = order === 'dispatch'
  const mention = order === 'mention' && !!spoken
  const rows = useMemo(
    () =>
      actual
        ? schedule.rows.toSorted((a, b) => (a.dispatch?.order ?? Infinity) - (b.dispatch?.order ?? Infinity))
        : mention && spoken
          ? spoken
          : schedule.rows,
    [actual, schedule, spoken, mention],
  )
  const list = useOrderMotion(rows, selected)
  if (!rows.length) return null
  const nested = rows.some((r) => r.intent.parentIntentId)
  const label = (row: Scheduled) => displayReading(reading(row.intent), state, tr)
  const ancestors = new Set<Scheduled>()
  for (let p = rows.find((r) => r.intent.id === selected)?.parent; p; p = p.parent) ancestors.add(p)
  const reason = (incomplete && actual) || !ranked ? undefined : waitReason(rows, selected)
  const description =
    reason &&
    [
      label(reason.child),
      tr(progress[reason.child.status]),
      label(reason.cause),
      tr(progress[reason.cause.status] ?? statuses[reason.cause.status]),
    ].join(' · ')
  const note = mention
    ? '按原话中的提及位置排列，右侧保留规划顺序。'
    : actual
      ? incomplete
        ? '分派记录不全，仅按保留的回执排列。'
        : '按首次分派排列，未分派的意图在后。'
      : !ranked
        ? '该轮未保存顺序，按记录显示。'
        : nested
          ? '同级按优先级启动，子意图等待前置完成。'
          : '同级优先级高的先启动，独立意图可并行。'
  return (
    <section
      className="iq-plan"
      aria-label={tr('意图调度')}
      data-order={actual ? 'dispatch' : mention ? 'mention' : 'plan'}
      data-expanded={expanded || undefined}
      data-review={full || undefined}
    >
      <div className="iq-top">
        <strong>
          <GitFork size={15} aria-hidden />
          {tr(full ? '本轮调度' : '意图调度')}
        </strong>
        <div className="iq-order" role="group" aria-label={tr('排列方式')}>
          {spoken && (
            <button type="button" aria-pressed={mention} onClick={() => sort('mention')}>
              {tr('按原话')}
            </button>
          )}
          <button type="button" aria-pressed={!actual && !mention} onClick={() => sort('plan')}>
            {tr('按规划')}
          </button>
          <button type="button" aria-pressed={actual} onClick={() => sort('dispatch')}>
            {tr('按分派')}
          </button>
        </div>
        {!replay && rows.length > 2 && (
          <button
            type="button"
            className="iq-expand"
            aria-expanded={expanded}
            aria-label={tr(expanded ? '收起调度列表' : '展开调度列表')}
            title={tr(expanded ? '收起调度列表' : '展开调度列表')}
            onClick={() => expand(!expanded)}
          >
            {expanded ? <ChevronsDownUp size={16} aria-hidden /> : <ChevronsUpDown size={16} aria-hidden />}
          </button>
        )}
        {replay && (
          <button
            type="button"
            onClick={replay}
            className="iq-replay"
            title={tr('回放本轮')}
            aria-label={tr('回放本轮')}
          >
            <CirclePlay size={17} aria-hidden />
          </button>
        )}
      </div>
      <div
        ref={list}
        className="iq-rows"
        onKeyDown={(e) => {
          if (e.altKey || e.metaKey || e.ctrlKey) return
          const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.iq-row'))
          const n = all.indexOf(e.target as HTMLButtonElement)
          if (n < 0) return
          const target =
            e.key === 'ArrowUp'
              ? n - 1
              : e.key === 'ArrowDown'
                ? n + 1
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? rows.length - 1
                    : undefined
          if (target === undefined) return
          e.preventDefault()
          e.stopPropagation()
          all[(target + rows.length) % rows.length].focus()
        }}
      >
        {rows.map((row, index) => {
          const { intent, rank, priority, dispatch, parent, status } = row
          const name = label(row)
          const id = intent.entities.orderId
          const chosen = selected === intent.id
          const Icon = stateIcon(status)
          const ready = parent?.status === 'completed'
          const parentLabel = parent
            ? tr('前置') + ' ' + (parent.rank ? '#' + parent.rank + ' ' : '') + label(parent)
            : intent.parentIntentId
              ? tr('前置记录缺失')
              : undefined
          const planNumber = rank && tr('规划第 {n} 项').replace('{n}', String(rank))
          const startNumber =
            dispatch && !incomplete ? tr('分派顺序 {n}').replace('{n}', String(dispatch.order)) : undefined
          const number = mention ? index + 1 : actual ? (startNumber ? dispatch?.order : undefined) : rank
          const other = actual || mention ? planNumber : startNumber
          const stateLabel = tr(progress[status] ?? statuses[status] ?? '已识别')
          const level = priority !== undefined ? tr('优先级') + ' ' + priority : undefined
          const description = [name, id, level, planNumber, parentLabel, stateLabel, startNumber]
            .filter(Boolean)
            .join(' · ')
          return (
            <button
              type="button"
              key={intent.id}
              className="iq-row"
              data-rank={rank}
              data-status={status}
              data-parent={parent?.rank}
              data-depth={row.depth}
              data-released={ready || undefined}
              data-ancestor={ancestors.has(row) || undefined}
              data-dispatched={dispatch && !incomplete ? dispatch.order : undefined}
              aria-label={description}
              title={description}
              aria-pressed={selected ? chosen : undefined}
              style={{ '--depth': actual || mention ? 0 : Math.min(row.depth, 3) } as CSSProperties}
              onClick={() => inspect(row, actual && !!dispatch)}
            >
              <span className="iq-number" aria-hidden>
                {number ?? (actual && dispatch ? <Check size={13} /> : <CircleMinus size={13} />)}
              </span>
              <span className="iq-main">
                <span className="iq-name">
                  <bdi className="ellipsis">{name}</bdi>
                  {level && <span className="iq-weight">{level}</span>}
                </span>
                {(parentLabel || id) && (
                  <span className="iq-lower">
                    {parentLabel && <span className="ellipsis">{parentLabel}</span>}
                    {id && <bdi className="ellipsis">{id}</bdi>}
                  </span>
                )}
              </span>
              <span className="iq-result">
                <span className="iq-status">
                  {Icon && <Icon size={12} aria-hidden />}
                  {stateLabel}
                </span>
                {other && <span className="iq-extra">{other}</span>}
              </span>
            </button>
          )
        })}
      </div>
      {reason && description ? (
        <button
          type="button"
          className="iq-reason"
          title={tr('定位前置记录') + ' · ' + description}
          aria-label={tr(reason.key === here ? '当前前置记录' : '定位前置记录') + ' · ' + description}
          aria-disabled={reason.key === here || undefined}
          onClick={() => {
            if (reason.key !== here) locate(reason.key)
          }}
        >
          <bdi>{label(reason.child)}</bdi>
          <span>{tr(progress[reason.child.status])}</span>
          <ArrowRight size={12} aria-hidden />
          <bdi>{label(reason.cause)}</bdi>
          <strong>{tr(progress[reason.cause.status] ?? statuses[reason.cause.status])}</strong>
          {reason.key === here ? <Check size={14} aria-hidden /> : <CirclePlay size={15} aria-hidden />}
        </button>
      ) : (
        <span className="iq-note">{tr(note)}</span>
      )}
    </section>
  )
}

export function ReplaySchedule({
  selected,
  steps,
  state,
  seek,
  full,
}: {
  selected: Step
  steps: Step[]
  state: State
  seek: (key: string) => void
  full: boolean
}) {
  const { turn } = selected
  const local = useMemo(() => steps.filter((p) => p.turn === turn), [steps, turn])
  const through = full ? local.at(-1) : selected
  const schedule = useMemo(
    () =>
      through &&
      intentSchedule(
        {
          sessionId: turn.session.id,
          messageId: turn.input.id,
          intents: turn.intents,
          jobs: turn.jobs,
          events: turn.events,
        },
        { steps: local, through },
      ),
    [through, local, turn],
  )
  if (!schedule || !schedule.rows.length) return null
  return (
    <IntentSchedule
      input={turn.input}
      schedule={schedule}
      state={state}
      selected={selected.actor}
      full={full}
      locate={seek}
      here={full ? undefined : selected.key}
      inspect={(row, dispatch) => {
        const key = dispatch ? row.dispatch?.key : row.recognition
        if (key) seek(key)
      }}
    />
  )
}
