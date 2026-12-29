import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  ChartNoAxesColumn,
  Check,
  ChevronLeft,
  ChevronRight,
  CirclePause,
  Crosshair,
  Search,
  Database,
  MessageSquareText,
  Pause,
  Play,
  Radio,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
  Workflow,
  RefreshCw,
} from 'lucide-react'
import { useSlotTrail } from './useSlotTrail'
import { ReplaySchedule } from './IntentSchedule'
import { ReplayFind } from './ReplayFind'
import { replaySequence } from './replaySequence'
import type { Session, State } from '../shared'
import { IntentGear, SignalWheel, pathTitle, pathItem, slotItem } from './IntentDials'
import { RangeInput } from './RangeInput'
import { slotHistory, locksIntent } from './intentReading'
import type { Step } from './dialogueTimeline'
import { turnFindings, type Finding } from './dialogueAnalysis'
import { primaryOrderField, slotLabel } from './dialogueEntities'
import { DialogueText, ParallelIntent, SlotReplay } from './DialogueText'
import { displayReading, slotValue, SlotList, sourceNames, CandidatePlan } from './SignalValues'
import { useT } from './i18n'
import { Modal, navigateHash, stamp } from './ui'
import { SignalSwitch } from './Preferences'
import './dialogue-replay.css'

type Props = {
  state: State
  session: Session
  focus?: string
  atEnd?: boolean
  anchor?: string
  recognition?: string
  field?: string
  source?: string
  onNavigate?: () => void
  close: () => void
}
const icons = {
  preview: Radio,
  prefetch: Database,
  flow: Workflow,
  intent: Crosshair,
  tool: Wrench,
  control: ShieldCheck,
  reply: MessageSquareText,
}
const stages = {
  preview: '预判',
  prefetch: '只读预取',
  flow: '流程',
  intent: '识别',
  tool: '工具',
  control: '策略',
  reply: '回复',
}
const filters = {
  all: '全部步骤',
  preview: '意图预判',
  switch: '意图变化',
  slots: '补槽与更正',
  prefetch: '只读预取',
  flow: '流程节点',
  tools: '工具与审批',
}
type Filter = keyof typeof filters
type Translate = (s: string) => string
const match: Record<Filter, (step: Step) => boolean> = {
  all: () => true,
  preview: (s) => s.stage === 'preview',
  switch: (s) => !!s.switched || s.label === '候选变化',
  slots: (s) => s.changes.some((c) => c.kind !== '沿用' && c.kind !== '已识别'),
  prefetch: (s) => s.stage === 'prefetch',
  flow: (s) => s.stage === 'flow',
  tools: (s) => s.stage === 'tool',
}
const time = (s: Step) => {
  const n = s.at - s.turn.input.createdAt
  return (n < 0 ? '−' : '+') + Math.abs(n) + ' ms'
}
function caption(s: Step, state: State, tr: Translate) {
  if (s.point) return pathTitle(s.point, state, tr)
  if (s.stage === 'prefetch') return s.detail ?? tr('语音预取')
  if (s.job) return state.capabilities.find((c) => c.id === s.job!.capabilityId)?.name ?? s.job.capabilityId
  if (s.reading?.type) return displayReading(s.reading, state, tr)
  return s.text || tr(s.label)
}

// A long call can contain thousands of steps. Keep one button per visible
// row plus overscan, and retain the selected row even when scrolling away.
function ReplayIndex({
  rows,
  index,
  state,
  seek,
}: {
  rows: Step[]
  index: number
  state: State
  seek: (n: number) => void
}) {
  const tr = useT()
  const list = useRef<HTMLDivElement>(null)
  const [head, start] = useState(0)
  const virtual = rows.length > 80
  const first = virtual ? Math.max(0, Math.min(rows.length - 36, head)) : 0
  const positions = Array.from({ length: virtual ? 36 : rows.length }, (_, i) => first + i)
  if (index < first) positions.unshift(index)
  else if (index > positions[positions.length - 1]) positions.push(index)
  function measure(box: HTMLDivElement) {
    if (!virtual) return
    const row = box.querySelector('button')
    if (!row) return
    // The dialog scales during entry. Use untransformed layout sizes.
    // Keep the tile's subpixel width for long horizontal histories.
    const position =
      box.scrollWidth > box.clientWidth
        ? box.scrollLeft / (parseFloat(getComputedStyle(row).width) + 4)
        : box.scrollTop / row.offsetHeight
    if (Number.isFinite(position)) start(Math.max(0, Math.floor(position / 8) * 8 - 8))
  }
  useLayoutEffect(() => {
    const box = list.current
    const active = box?.querySelector<HTMLButtonElement>('[aria-current="step"]')
    if (!box || !active) return
    const align = () => {
      const { offsetTop: y, offsetLeft: x, offsetWidth: w, offsetHeight: h } = active
      if (y < box.scrollTop || y + h > box.scrollTop + box.clientHeight)
        box.scrollTop = y - (box.clientHeight - h) / 2
      if (x < box.scrollLeft || x + w > box.scrollLeft + box.clientWidth)
        box.scrollLeft = x - (box.clientWidth - w) / 2
      measure(box)
    }
    align()
    if (box.contains(document.activeElement)) active.focus({ preventScroll: true })
    const watcher = new ResizeObserver(align)
    watcher.observe(box)
    return () => watcher.disconnect()
  }, [rows, index])
  return (
    <div
      className="dr-index"
      ref={list}
      role="group"
      aria-label={tr('关键行为')}
      data-windowed={virtual || undefined}
      style={{ '--total': rows.length } as CSSProperties}
      onScroll={virtual ? (e) => measure(e.currentTarget) : undefined}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return
        const n =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? rows.length - 1
              : e.key === 'ArrowUp'
                ? index - 1
                : e.key === 'ArrowDown'
                  ? index + 1
                  : e.key === 'PageUp'
                    ? index - 8
                    : e.key === 'PageDown'
                      ? index + 8
                      : undefined
        if (n === undefined) return
        e.preventDefault()
        seek(n)
      }}
    >
      {positions.map((n) => {
        const s = rows[n]
        const Icon = icons[s.stage]
        const label = s.switched || s.label
        const title = caption(s, state, tr)
        const heading =
          tr('第 {n} 轮').replace('{n}', String(s.turn.ordinal)) +
          ' · ' +
          tr(title === tr(label) ? stages[s.stage] : label)
        return (
          <button
            type="button"
            key={s.key}
            aria-current={n === index ? 'step' : undefined}
            data-stage={s.stage}
            style={virtual ? ({ '--step': n } as CSSProperties) : undefined}
            tabIndex={index === n ? 0 : -1}
            data-turn={s.turn.ordinal}
            onClick={() => seek(n)}
            title={heading + ' · ' + title}
          >
            <i>
              <Icon size={14} aria-hidden />
            </i>
            <span>
              <small className="ellipsis">{heading}</small>
              <b className="ellipsis">{title}</b>
            </span>
            <time>{time(s)}</time>
          </button>
        )
      })}
    </div>
  )
}

function describe(s: Step, tr: Translate) {
  const event = s.event?.type
  if (s.held) return tr('这一轮没有新意图，保留上次识别结果。')
  if (s.stage === 'preview') {
    if (s.gap) return tr('此前的预判记录有缺失，无法比较相邻两次的变化。')
    if (s.reading?.limited) return tr('本段语音的预判记录已达上限。后续以终稿为准。')
    if (!s.reading?.type) return tr('这次预判已撤回，等待新的识别结果。')
    if (s.reading.source && s.reading.plan)
      return tr('这是当时的语音预判。顺序、前置关系和审批要求以正式提交为准，记录中没有临时转写或槽位值。')
    if (s.reading.source) return tr('语音预判仅保留类别、待补项和槽位版本。临时转写与具体值不写入这条记录。')
    if (s.partial) return tr('临时记录已轮换，版本号只表示值发生过变化。')
    return tr('这是临时判断。提交后会按最终输入重新核对。')
  }
  if (s.stage === 'intent') {
    if (s.detail) return s.detail.split(' · ').map(tr).join(' · ')
    if (s.reading?.missing.length) return tr('等待客户补充信息。')
    if (s.switched === '预判变化') return tr('正式判断与最后一次预判不同，后续处理以终稿为准。')
    if (s.label === '续接意图') return tr('续接先前请求，任务仍归原轮次。')
    if (s.reading?.type === 'unknown') return tr('没有匹配到明确意图。')
    return tr('已记录本轮意图，办理结果见后续回执。')
  }
  if (s.point?.kind === 'node') return tr('这是当时的规划路径。实际办理结果请核对任务回执。')
  if (s.point?.kind === 'match')
    return tr(s.point.requiresApproval ? '已匹配能力，办理前需要审批。' : '已匹配能力，尚未收到执行回执。')
  if (event === 'intent.preloaded' || event === 'voice.prefetch')
    return tr('只读预取不会创建任务。最终是否复用由正式规划决定。')
  if (event === 'execution.queued') return tr('任务已进入队列，尚未分派。')
  if (event === 'execution.waiting_approval') return tr('这一步需要人工审批，尚未执行。')
  if (event === 'execution.approved') return tr('审批已通过，仍需等待执行回执。')
  if (event === 'execution.dispatched') return tr('任务已分派，尚不能确认结果。')
  if (event === 'execution.receipt_withdrawal_requested') return tr('客户提出了撤回请求，尚未确认撤回结果。')
  if (event === 'execution.dependency_ready') return tr('前置任务已完成，当前任务仍需核对审批和分派记录。')
  if (event === 'execution.uncertain') return tr('执行结果待核实，请先检查回执。')
  if (event === 'execution.completed') return tr('已收到这一步的完成记录。')
  if (s.stage === 'reply' && event === 'response.generated')
    return tr('回复已生成，播放或送达情况需另查回执。')
  return ''
}

function findingText(f: Finding, state: State, tr: Translate) {
  const { step: s, field, reads } = f
  if (field) {
    const value = [field.before, field.after].filter((v) => v !== undefined).map((v) => slotValue(v, tr))
    return [tr(slotLabel(field.name)), value.join(' → ')].filter(Boolean).join(' · ')
  }
  if (reads)
    return [
      reads.recorded && !reads.incomplete ? tr('临时预取') + ' ' + reads.recorded : undefined,
      tr('本轮复用') + ' ' + reads.reused,
    ]
      .filter(Boolean)
      .join(' · ')
  if (s.point?.branch)
    return [
      s.point.title,
      s.point.field ? tr(slotLabel(s.point.field)) : undefined,
      tr(s.point.branch === 'yes' ? '是' : '否'),
    ]
      .filter(Boolean)
      .join(' · ')
  if (s.switched && s.previous && s.reading)
    return displayReading(s.previous, state, tr) + ' → ' + displayReading(s.reading, state, tr)
  if (s.job)
    return [caption(s, state, tr), typeof s.job.input.orderId === 'string' ? s.job.input.orderId : undefined]
      .filter(Boolean)
      .join(' · ')
  return s.reading?.type ? displayReading(s.reading, state, tr) : s.text || time(s)
}

function elapsed(ms: number) {
  return ms < 1000
    ? ms + ' ms'
    : ms < 60000
      ? Number((ms / 1000).toFixed(2)) + ' s'
      : Math.floor(ms / 60000) + ' min ' + Math.floor((ms % 60000) / 1000) + ' s'
}

function Detail({
  step: s,
  located,
  state,
  seekTurn,
  close,
  steps,
  seekPoint,
  playing,
}: {
  step: Step
  located?: string
  playing: boolean
  state: State
  seekTurn: (n: number) => void
  close: () => void
  steps: Step[]
  seekPoint: (key: string) => void
}) {
  const tr = useT()
  const Icon = icons[s.stage]
  const value = s.reading
  const [review, analyze] = useState<string>()
  const reviewButton = useRef<HTMLButtonElement>(null)
  const facts = useMemo(() => turnFindings(steps, s), [steps, s.turn])
  const inspecting = review === s.key && !playing
  useEffect(() => {
    if (playing || review !== s.key) analyze(undefined)
  }, [s.key, playing])
  const path = useMemo(
    () =>
      s.point && s.actor
        ? steps.filter((p) => p.actor === s.actor && p.turn.input.id === s.turn.input.id && p.point)
        : [],
    [steps, s.actor, s.point, s.turn.input.id],
  )
  const actor = s.turn.session.intents.find((i) => i.id === s.actor)
  const slots = useMemo(
    () =>
      actor && s.point
        ? slotHistory(s.turn.session, s.turn.events, actor).map(({ key, change }) =>
            slotItem(change, key, tr),
          )
        : [],
    [s.turn, actor, !!s.point, tr],
  )
  const [manual, markManual] = useState<{ step: string; item: string }>()
  const tested = s.point?.field
  const locked = s.stage !== 'preview' && (s.locked ?? locksIntent(actor))
  const { input, ordinal } = s.turn
  const note = describe(s, tr)
  const job = s.job
  const event = s.event
  const dispatch = event?.type === 'execution.dispatched' ? job : undefined
  const trail = useSlotTrail({
    actor,
    dispatch,
    replay: true,
    token:
      locked &&
      !inspecting &&
      (dispatch || ((s.stage === 'intent' || tested) && actor?.messageId === input.id))
        ? located
          ? s.key + '/' + located
          : s.key
        : undefined,
  })
  function open(link: string) {
    close()
    navigateHash(link)
  }
  const words =
    s.stage === 'reply'
      ? s.turn.responses.find((m) => m.id === event?.data.messageId || m.id === s.key)
      : input
  const delta = s.at - input.createdAt
  const calls = input.caseInfo?.dispatch?.calls
  const prefetch =
    s.stage === 'intent' && !s.origin && s.reading && s.turn.intents[0]?.id === event?.intentId
      ? calls?.filter((c) => c.phase === 'partial')
      : undefined
  return (
    <div ref={trail} className="dr-detail" data-stage={s.stage} aria-label={tr('步骤详情')} role="region">
      <div className="dr-heading">
        <span>
          <Icon size={16} />
          {tr(s.label)}
        </span>
        <small>
          {tr('第 {n} 轮').replace('{n}', String(ordinal))}
          <time> · {stamp(s.at, true)}</time>
        </small>
        {!!facts.length && (
          <button
            ref={reviewButton}
            type="button"
            className="dr-review"
            aria-expanded={inspecting}
            onClick={() => analyze(inspecting ? undefined : s.key)}
          >
            <ChartNoAxesColumn size={14} aria-hidden />
            {tr(inspecting ? '返回步骤' : '分析本轮')}
          </button>
        )}
      </div>
      {s.turn.intents.length > 1 && (
        <ReplaySchedule
          key={s.turn.input.id}
          selected={s}
          steps={steps}
          state={state}
          seek={(key) => {
            analyze(undefined)
            seekPoint(key)
          }}
          full={inspecting}
        />
      )}
      <div className="dr-body">
        {inspecting ? (
          <div className="dr-facts" role="group" aria-label={tr('本轮分析')}>
            <p>{tr('选择一项可定位到对应步骤。耗时按同一任务的回执计算。')}</p>
            {facts.map((f) => (
              <button
                type="button"
                key={f.step.key + '/' + f.label + '/' + (f.field?.name ?? '')}
                data-stage={f.step.stage}
                onClick={() => {
                  analyze(undefined)
                  seekPoint(f.step.key)
                  reviewButton.current?.focus()
                }}
              >
                <span>{tr(f.label)}</span>
                <b>{findingText(f, state, tr)}</b>
                {f.span && (
                  <small title={f.span.ms + ' ms'}>
                    {tr(f.span.label)} {elapsed(f.span.ms)}
                  </small>
                )}
                <ChevronRight size={14} aria-hidden />
              </button>
            ))}
          </div>
        ) : (
          <>
            <div
              className="dr-surface"
              key={s.key}
              data-keep-title={
                !s.switched && !!value?.type && (s.point || s.held || s.previous) ? true : undefined
              }
            >
              <div className="dr-line">
                <div className="dr-time">
                  {delta < 0 ? tr('提交前') : tr('提交后')} <b>{Math.abs(delta)} ms</b>
                </div>
                {value?.source && <span>{tr(sourceNames[value.source])}</span>}
                {s.stage === 'preview' && value && <span>v{value.revision}</span>}
                {s.partial && <span>{tr('保留摘要')}</span>}
                {s.gap && s.stage === 'tool' && <span>{tr('部分回执已省略')}</span>}
              </div>
              <div className="dr-decision" data-change={s.switched || undefined}>
                {value?.type && (
                  <IntentGear
                    locked={locked}
                    pending={s.stage === 'preview'}
                    run={manual?.step === s.key ? s.key + '/' + manual.item : s.key}
                    phase={s.held ? 'hold' : s.switched ? 'shift' : s.stage === 'intent' ? 'lock' : 'advance'}
                  />
                )}
                {s.switched && s.previous && (
                  <>
                    <span>{displayReading(s.previous, state, tr)}</span>
                    <ArrowRight size={20} aria-hidden />
                  </>
                )}
                <strong>
                  {s.point && value
                    ? displayReading(value, state, tr)
                    : s.stage === 'prefetch' || value?.type
                      ? caption(s, state, tr)
                      : tr(s.label)}
                </strong>
                {event?.type === 'execution.completed' && <Check size={18} aria-hidden />}
              </div>
              {s.held && <b className="dr-kind">{tr('上次识别')}</b>}
              {s.switched && <b className="dr-kind">{tr(s.switched)}</b>}
              {s.origin !== undefined && (
                <button className="dr-source" onClick={() => seekTurn(s.origin!)}>
                  {tr('回看第 {n} 轮').replace('{n}', String(s.origin))}
                  <ArrowUpRight size={13} />
                </button>
              )}
              {s.text && (
                <div className="dr-words">
                  <small>
                    {tr(s.stage === 'preview' ? '临时输入' : s.stage === 'reply' ? '本轮回复' : '客户原话')}
                  </small>
                  <p>
                    {words && s.text === words.text && s.stage !== 'preview' ? (
                      <DialogueText message={words} />
                    ) : s.stage === 'preview' ? (
                      <DialogueText temporary={s.text} />
                    ) : (
                      s.text
                    )}
                  </p>
                </div>
              )}
              {job && (
                <div className="dr-task">
                  <small>{tr('关联能力')}</small>
                  <b>{caption(s, state, tr)}</b>
                  {typeof job.input.orderId === 'string' && job.input.orderId !== value?.slots.orderId && (
                    <code>{job.input.orderId}</code>
                  )}
                  {job.sandbox && <span>{tr('沙盒')}</span>}
                </div>
              )}
              {value?.plan && <CandidatePlan plan={value.plan} state={state} />}
              {s.changes.length > 0 && (
                <div className="dr-fields">
                  <small>{tr('槽位变化')}</small>
                  <SlotList changes={s.changes} located={located} animate />
                </div>
              )}
              {note && !s.point && <p className="dr-note">{note}</p>}
              {!!prefetch?.length && (
                <div className="dr-read">
                  {tr('临时预取')} · {prefetch.length} {tr('次')}
                  <span>
                    {tr('本轮复用')} {input.caseInfo?.dispatch?.partial}
                  </span>
                </div>
              )}
            </div>
            {s.point && (
              <div className="ig-stack">
                <SignalWheel
                  kind="flow"
                  flowName={path.find((p) => p.point?.flowName)?.point?.flowName}
                  items={path.map((p) => pathItem(p.point!, state, tr))}
                  active={path.findIndex((p) => p.key === s.key)}
                  onPick={(item) => seekPoint(item.key)}
                />
                <SignalWheel
                  kind="slots"
                  tested={tested}
                  preferred={primaryOrderField(actor, s.point.capabilityId)}
                  fields={actor?.entities}
                  cursor={s.key}
                  items={slots}
                  onManual={(item) => {
                    seekPoint(s.key)
                    markManual({ step: s.key, item: item.key })
                  }}
                />
              </div>
            )}
            {s.point && (
              <>
                {note && <p className="dr-note">{note}</p>}
                {input.text && (
                  <div className="dr-words">
                    <small>{tr('客户原话')}</small>
                    <p>
                      <DialogueText message={input} />
                    </p>
                  </div>
                )}
              </>
            )}
            <div className="dr-links">
              {event && !s.partial && (
                <button
                  type="button"
                  onClick={() =>
                    open(
                      'trace/' +
                        encodeURIComponent(s.turn.session.id) +
                        '?event=' +
                        encodeURIComponent(event.id),
                    )
                  }
                >
                  {tr('查看原始事件')}
                  <ArrowUpRight size={14} />
                </button>
              )}
              {job && (
                <button type="button" onClick={() => open('executions/' + encodeURIComponent(job.id))}>
                  {tr('查看任务')}
                  <ArrowUpRight size={14} />
                </button>
              )}
              {s.stage !== 'preview' && s.stage !== 'prefetch' && (
                <button
                  type="button"
                  onClick={() =>
                    open(
                      'sessions/' +
                        encodeURIComponent(s.turn.session.id) +
                        '?message=' +
                        encodeURIComponent(input.id),
                    )
                  }
                >
                  {tr('定位原话')}
                  <ArrowUpRight size={14} />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default function DialogueReplay({
  session,
  state,
  focus,
  atEnd,
  anchor,
  recognition,
  field,
  source,
  onNavigate,
  close,
}: Props) {
  const tr = useT()
  const [whole, setWhole] = useState(!focus)
  const [filter, select] = useState<Filter>('all')
  const [finding, showFind] = useState(false)
  const findButton = useRef<HTMLButtonElement>(null)
  const [speed, rate] = useState(1)
  const [playing, play] = useState(false)
  const detail = useRef<HTMLDivElement>(null)
  const sequence = useMemo(replaySequence, [])
  const latest = useMemo(() => sequence(state, session), [sequence, session, state.tasks, state.events])
  const [frames, pin] = useState(latest)
  const [picked, pick] = useState(() => {
    if (atEnd && focus) return frames.findLast((s) => s.turn.input.id === focus)?.key
    if (recognition)
      return frames.find(
        (s) => s.stage === 'intent' && s.actor === recognition && (!focus || s.turn.input.id === focus),
      )?.key
    if (anchor) return frames.findLast((s) => s.actor === anchor && s.reading)?.key
    if (source)
      return (
        frames.find((s) => s.key === source || s.event?.id === source) ??
        frames.find((s) => s.turn.input.id === source && s.stage === 'intent') ??
        frames.find((s) => s.turn.input.id === source)
      )?.key
  })
  const [location, locate] = useState(() => (field && picked ? { key: picked, field } : undefined))
  const changed = useMemo(
    () =>
      latest !== frames &&
      (frames.length !== latest.length ||
        latest.some(
          (s, n) => s.key !== frames[n].key || s.text !== frames[n].text || s.label !== frames[n].label,
        )),
    [frames, latest],
  )
  const scope = useMemo(
    () => (whole ? frames : frames.filter((s) => s.turn.input.id === focus)),
    [whole, focus, frames],
  )
  const counts = useMemo(
    () =>
      Object.fromEntries((Object.keys(filters) as Filter[]).map((k) => [k, scope.filter(match[k]).length])),
    [scope],
  )
  const grouped = useMemo(() => scope.some((s) => s.turn.intents.length > 1), [scope])
  const rows = useMemo(() => scope.filter(match[filter]), [scope, filter])
  const index = Math.max(
    0,
    rows.findIndex((s) => s.key === picked),
  )
  const current = rows[index]
  const located = location && location.key === current?.key ? location.field : undefined
  const multi =
    frames[0]?.turn.input.id !== frames.at(-1)?.turn.input.id ||
    frames.some((s) => s.turn.ordinal !== frames[0].turn.ordinal)
  function seek(n: number) {
    play(false)
    pick(rows[Math.min(rows.length - 1, Math.max(0, n))]?.key)
  }
  function toggle() {
    showFind(false)
    if (!playing && index === rows.length - 1) pick(rows[0]?.key)
    play(!playing)
  }
  function jump(ordinal: number) {
    showFind(false)
    select('all')
    play(false)
    setWhole(true)
    pick(frames.find((s) => s.turn.ordinal === ordinal && s.stage === 'intent')?.key)
  }
  useEffect(() => {
    const pause = () => {
      if (document.hidden) play(false)
    }
    document.addEventListener('visibilitychange', pause)
    return () => document.removeEventListener('visibilitychange', pause)
  }, [])
  const next = rows[index + 1]?.key
  useEffect(() => {
    if (!playing) return
    if (!next || (picked && current?.key !== picked)) {
      play(false)
      return
    }
    const timer = setTimeout(() => pick(next), 1500 / speed)
    return () => clearTimeout(timer)
  }, [playing, speed, current?.key, picked, next])
  useLayoutEffect(() => {
    const panel = detail.current
    if (!panel) return
    panel.scrollTop = 0
    // Keep the selected field visible, including below a long utterance.
    const slot = panel.querySelector('.is-slots [data-located]')
    if (slot)
      panel.scrollTop = Math.max(
        0,
        slot.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom + 14,
      )
  }, [current?.key, filter, whole, located])
  return (
    <Modal title={tr('意图与槽位回放')} onClose={close} width={grouped ? 1280 : 1000} className="dr-dialog">
      <div
        className="dr-shell"
        data-schedules={grouped || undefined}
        onKeyDown={(e) => {
          if (e.target instanceof Element && e.target.closest('dialog') !== e.currentTarget.closest('dialog'))
            return
          if (
            e.target instanceof HTMLInputElement ||
            e.target instanceof HTMLSelectElement ||
            e.altKey ||
            e.metaKey ||
            e.ctrlKey
          )
            return
          if (e.key === '/' && !finding && !e.nativeEvent.isComposing) {
            e.preventDefault()
            play(false)
            showFind(true)
          }
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            seek(index + (e.key === 'ArrowLeft' ? -1 : 1))
          }
        }}
      >
        <div className="dr-top">
          <strong className="ellipsis">{session.name}</strong>
          {focus && multi ? (
            <div className="dr-scope">
              {[false, true].map((b) => (
                <button
                  key={String(b)}
                  aria-pressed={whole === b}
                  onClick={() => {
                    if (b === whole) return
                    play(false)
                    // Widening the scope keeps the selected evidence in view.
                    // Fall back to all steps only if the focused turn has no matches.
                    if (!b && !frames.some((s) => s.turn.input.id === focus && match[filter](s)))
                      select('all')
                    pick(b || current?.turn.input.id === focus ? current?.key : undefined)
                    setWhole(b)
                  }}
                >
                  {tr(b ? '整个会话' : '本轮')}
                </button>
              ))}
            </div>
          ) : (
            <small>{tr(whole ? '整个会话' : '本轮')}</small>
          )}
          {changed && (
            <button
              type="button"
              className="dr-refresh"
              onClick={() => {
                play(false)
                pin(latest)
                const updated = latest.filter(
                  (row) => (whole || row.turn.input.id === focus) && match[filter](row),
                )
                if (!updated.length) select('all')
                if (!updated.some((row) => row.key === current?.key)) pick(undefined)
              }}
            >
              <RefreshCw size={13} />
              {tr('更新记录')}
            </button>
          )}
          <SignalSwitch compact />
        </div>
        {finding ? (
          <ReplayFind
            rows={rows}
            state={state}
            index={index}
            scope={tr(filters[filter])}
            seek={seek}
            close={() => {
              showFind(false)
              requestAnimationFrame(() => findButton.current?.focus())
            }}
          />
        ) : (
          <nav className="dr-filters" aria-label={tr('筛选关键行为')}>
            <button
              type="button"
              ref={findButton}
              className="dr-locate"
              aria-label={tr('在回放中查找')}
              aria-keyshortcuts="/"
              title={tr('在回放中查找') + ' · /'}
              onClick={() => {
                play(false)
                showFind(true)
              }}
            >
              <Search size={15} aria-hidden />
            </button>
            {(Object.keys(filters) as Filter[]).map((k) =>
              counts[k] > 0 || k === 'all' || k === filter ? (
                <button
                  key={k}
                  type="button"
                  aria-pressed={filter === k}
                  onClick={() => {
                    if (filter === k) return
                    play(false)
                    select(k)
                    pick(current && match[k](current) ? current.key : undefined)
                  }}
                >
                  {tr(filters[k])}
                  <span>{counts[k]}</span>
                </button>
              ) : null,
            )}
          </nav>
        )}
        {current ? (
          <>
            <div className="dr-content">
              <ReplayIndex rows={rows} index={index} state={state} seek={seek} />
              <div
                className="dr-inspect"
                ref={detail}
                onClickCapture={(e) => {
                  if (e.target instanceof Element && e.target.closest('button')) play(false)
                }}
              >
                <SlotReplay.Provider
                  value={(i, field) => {
                    const target = scope.find(
                      (s) => s.stage === 'intent' && s.actor === i.id && s.turn.input.id === i.messageId,
                    )
                    if (
                      !target ||
                      (target.key === current.key && field === located) ||
                      !target.changes.some((c) => c.name === field && c.after === i.entities[field])
                    )
                      return
                    return () => {
                      play(false)
                      showFind(false)
                      select('all')
                      locate({ key: target.key, field })
                      pick(target.key)
                    }
                  }}
                >
                  <ParallelIntent.Provider
                    value={current.turn.intents.length > 1 ? current.actor : undefined}
                  >
                    <Detail
                      step={current}
                      located={located}
                      playing={playing}
                      state={state}
                      seekTurn={jump}
                      close={() => {
                        close()
                        onNavigate?.()
                      }}
                      steps={scope}
                      seekPoint={(key) => {
                        play(false)
                        if (!rows.some((row) => row.key === key)) {
                          showFind(false)
                          select('all')
                        }
                        pick(key)
                      }}
                    />
                  </ParallelIntent.Provider>
                </SlotReplay.Provider>
              </div>
            </div>
            <div className="dr-player">
              <div className="dr-buttons">
                <button title={tr('从头开始')} aria-label={tr('从头开始')} onClick={() => seek(0)}>
                  <RotateCcw size={16} />
                </button>
                <button aria-label={tr('上一步')} disabled={index === 0} onClick={() => seek(index - 1)}>
                  <ChevronLeft size={18} />
                </button>
                <button
                  className="dr-play"
                  data-initial-focus
                  aria-label={tr(playing ? '暂停回放' : '播放回放')}
                  onClick={toggle}
                  disabled={rows.length <= 1}
                >
                  {playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
                </button>
                <button aria-label={tr('下一步')} disabled={!next} onClick={() => seek(index + 1)}>
                  <ChevronRight size={18} />
                </button>
              </div>
              <RangeInput
                aria-label={tr('回放进度')}
                min={1}
                max={rows.length}
                value={index + 1}
                disabled={rows.length === 1}
                aria-valuetext={index + 1 + ' / ' + rows.length + ' · ' + tr(stages[current.stage])}
                onChange={(e) => seek(Number(e.target.value) - 1)}
              />
              <output>
                {index + 1} / {rows.length}
              </output>
              <select
                aria-label={tr('回放速度')}
                value={speed}
                onChange={(e) => rate(Number(e.target.value))}
              >
                {[0.5, 1, 1.5, 2].map((v) => (
                  <option key={v} value={v}>
                    {v}×
                  </option>
                ))}
              </select>
            </div>
            <div className="dr-legend">
              <span>
                <CirclePause size={13} />
                {tr('按步骤播放，时间相对客户提交。回放不会执行任务。')}
              </span>
              {scope.some((s) => s.turn.input.caseInfo?.previews?.truncated) && (
                <span>
                  <Sparkles size={13} />
                  {tr('部分预判记录已省略')}
                </span>
              )}
            </div>
          </>
        ) : (
          <p className="empty">{tr('没有关联的轮次事件')}</p>
        )}
      </div>
    </Modal>
  )
}
