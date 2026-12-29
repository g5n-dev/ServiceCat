import { ArrowRight, CirclePlay, Radio, Sparkles, Repeat2 } from 'lucide-react'
import { useEffect, useMemo, useState, useLayoutEffect, useRef, type ComponentProps } from 'react'
import type { Session, State, Intent } from '../shared'
import type { Turn } from '../turns'
import { useIntentGroup } from './intentChoice'
import { slotLabel } from './dialogueEntities'
import { IntentGear } from './IntentDials'
import { livePath, savedPath } from './intentPath'
import {
  activeVoicePreview,
  differences,
  hypothesis,
  reading,
  locksIntent,
  changedPlan,
} from './intentReading'
import { useT } from './i18n'
import { displayReading, slotValue, sourceNames, CandidatePlan } from './SignalValues'
import './intent-signals.css'

type ReplayView = typeof import('./DialogueReplay').default
// Load only on request. Keep a slow or failed chunk local to the opener,
// and never allow a late response to open in another conversation.
export function DeferredReplay(props: ComponentProps<ReplayView>) {
  const tr = useT()
  const [View, ready] = useState<ReplayView>()
  const [failed, fail] = useState(false)
  useEffect(() => {
    let active = true
    import('./DialogueReplay')
      .then((module) => {
        if (active) ready(() => module.default)
      })
      .catch(() => {
        if (active) fail(true)
      })
    return () => {
      active = false
    }
  }, [])
  if (View) return <View {...props} />
  return (
    <div className="is-loading" role={failed ? 'alert' : 'status'}>
      {tr(failed ? '回放未能加载。可继续对话，稍后刷新页面再试。' : '正在加载')}
      <button type="button" onClick={props.close}>
        {tr('关闭')}
      </button>
    </div>
  )
}
type Props = { session: Session; state: State }
function priorReading(s: Session, events: State['events'], i: Intent) {
  const prior = events.findLast(
    (e) =>
      e.sessionId === s.id &&
      e.intentId === i.id &&
      e.type === 'intent.hypothesis.updated' &&
      typeof e.data.revision === 'number' &&
      e.data.revision < i.revision,
  )
  if (prior) return hypothesis(prior)
  if (i.resumesId) {
    const old = s.intents.find((v) => v.id === i.resumesId)
    if (old) return reading(old)
  }
}

// Visible while speaking or editing, even when the inspector is collapsed.
// Voice events carry only labels and versions. Never fill an order number from another turn.
export function LivePrediction({ state, session }: Props) {
  const tr = useT()
  const last = session.intents.at(-1)
  const draft = last?.status === 'provisional' ? last : undefined
  const voice = useMemo(
    () => (draft ? undefined : activeVoicePreview(session, state.events)),
    [session, state.events, draft],
  )
  const [expired, expire] = useState('')
  useEffect(() => {
    if (!voice) return
    const timer = setTimeout(() => expire(voice.id), Math.max(0, voice.time + 65000 - Date.now()))
    return () => clearTimeout(timer)
  }, [voice?.id])
  const active =
    draft &&
    state.events.findLast(
      (e) =>
        e.sessionId === session.id &&
        e.type === 'intent.hypothesis.updated' &&
        e.intentId === draft.id &&
        e.data.revision === draft.revision,
    )
  const current = draft
    ? (active && hypothesis(active)) || reading(draft)
    : voice && voice.id !== expired
      ? hypothesis(voice)
      : undefined
  if (session.status !== 'active' || !current?.type || current.type === 'unknown') return null
  const prev =
    voice &&
    state.events.findLast(
      (e) =>
        e.sessionId === session.id &&
        e.type === 'voice.intent' &&
        e.id !== voice.id &&
        e.data.turnId === voice.data.turnId,
    )
  const previous = draft ? priorReading(session, state.events, draft) : prev ? hypothesis(prev) : undefined
  const swapped = previous?.type && previous.type !== current.type && previous.type !== 'unknown'
  const fields = differences(previous, current)
  const label = displayReading(current, state, tr)
  return (
    <div className="is-forecast" role="status" aria-label={tr('意图预判')} aria-atomic="true">
      <span className="is-predict">
        <Radio size={14} aria-hidden />
        {tr('意图预判')}
      </span>
      <span className="is-current">
        {swapped && (
          <>
            <s>{displayReading(previous, state, tr)}</s>
            <ArrowRight size={13} aria-hidden />
          </>
        )}
        <b key={label}>{label}</b>
      </span>
      {fields.map((f) => (
        <span className="is-field" data-change={f.kind} key={f.name}>
          <span>{tr(slotLabel(f.name))}</span>
          {(f.kind === '已更正' || f.kind === '已补齐') && <em>{tr(f.kind)}</em>}
          {f.kind === '已更正' && f.name === 'orderId' && typeof f.before === 'string' && (
            <>
              <s>{slotValue(f.before, tr)}</s>
              <ArrowRight size={12} aria-hidden />
            </>
          )}
          <b key={JSON.stringify([f.kind, f.after])}>
            {f.after === undefined ? tr(f.kind) : slotValue(f.after, tr)}
          </b>
        </span>
      ))}
      {current.source && <small>{tr(sourceNames[current.source])}</small>}
      {current.plan && (
        <CandidatePlan
          key={(active || voice)?.id}
          plan={current.plan}
          changed={changedPlan(previous, current)}
          state={state}
        />
      )}
      {!current.plan && previous?.plan && <small>{tr('已调整为单一意图')}</small>}
    </div>
  )
}

// Build the full, session-scoped sequence only on explicit inspection.
export function ReplayButton({
  state,
  session,
  focus,
  summary = false,
  recognition,
  source,
  beforeOpen,
  onNavigate,
}: Props & {
  focus?: Turn | null
  summary?: boolean
  source?: string
  recognition?: string
  beforeOpen?: () => void
  onNavigate?: () => void
}) {
  const tr = useT()
  const key = session.id + '/' + (focus?.input.id ?? '')
  const [open, setOpen] = useState('')
  useEffect(() => {
    if (open && open !== key) setOpen('')
  }, [key])
  const input = focus === undefined ? session.messages.findLast((m) => m.role === 'user') : focus?.input
  if (!input) return null
  const recorded = input.caseInfo?.previews?.steps
  const previews = recorded?.filter((s) => s.type && s.type !== 'unknown')
  const switches =
    recorded?.filter((step, index) => {
      const last = recorded[index - 1]
      return (
        last?.type &&
        last.type !== 'unknown' &&
        step.type &&
        step.type !== 'unknown' &&
        last.type !== step.type
      )
    }).length ?? 0
  const truncated = input.caseInfo?.previews?.truncated
  const first = previews?.[0]
  const lead = first && input.createdAt - first.at
  return (
    <>
      <button
        type="button"
        className="is-replay"
        aria-haspopup="dialog"
        aria-label={tr('意图与槽位回放')}
        onClick={() => {
          beforeOpen?.()
          setOpen(key)
        }}
      >
        <CirclePlay size={17} aria-hidden />
        {tr('意图与槽位回放')}
        {summary && previews?.length ? (
          <small>
            <Sparkles size={12} aria-hidden />
            {tr(truncated ? '保留的预判' : '预判')} {previews.length}
            {!truncated && switches > 0 && (
              <>
                {' '}
                · {tr('切换')} {switches}
              </>
            )}
            {!truncated && lead !== undefined && lead > 0 && (
              <>
                {' '}
                · {tr('提前')} {lead} ms
              </>
            )}
          </small>
        ) : (
          <ArrowRight size={14} aria-hidden />
        )}
      </button>
      {open === key && (
        <DeferredReplay
          key={key}
          session={session}
          state={state}
          focus={focus?.input.id}
          recognition={recognition}
          source={source}
          onNavigate={onNavigate}
          close={() => setOpen('')}
        />
      )}
    </>
  )
}

// With the sidebar collapsed, keep the confirmed intent and the last
// receipt next to the transcript. An unconfirmed draft cannot replace it.
export function CurrentSignal({ session, state, inspect }: Props & { inspect?: () => void }) {
  const tr = useT()
  const last = session.intents.findLast((i) => !!i.messageId && i.status !== 'provisional')
  const { group, current: intent, choose } = useIntentGroup(session, last)
  const multiple = group.length > 1
  const position = intent ? group.indexOf(intent) : 0
  const advance = (offset: number) => choose(group[(position + offset + group.length) % group.length].id)
  const [anchor, show] = useState<string>()
  const point = useMemo(
    () =>
      intent && locksIntent(intent)
        ? livePath(state.events, state.tasks, session.id, intent.id, savedPath(session, intent)).at(-1)
        : undefined,
    [session.id, session.messages, intent, state.tasks, state.events],
  )
  const locked = locksIntent(intent)
  const label = intent && (locked || multiple) ? displayReading(reading(intent), state, tr) : undefined
  const status =
    multiple && intent?.entities.orderId
      ? intent.entities.orderId
      : intent?.missingSlot
        ? tr('等待补充') + ' · ' + tr(slotLabel(intent.missingSlot))
        : point?.kind === 'node'
          ? point.title
          : point
            ? tr(point.label)
            : undefined
  const input = session.messages.findLast((m) => m.role === 'user')
  const signal = [intent?.id, intent?.status, point?.key, input?.id].join('/')
  const previous = useRef({ signal, label, status })
  const [movement, move] = useState<{ signal: string; shift: boolean; advance: boolean }>()
  useLayoutEffect(() => {
    const last = previous.current
    if (last.signal !== signal)
      move({ signal, shift: !!last.label && label !== last.label, advance: status !== last.status })
    previous.current = { signal, label, status }
  }, [signal, label, status])
  const active = movement?.signal === signal ? movement : undefined
  return (
    <>
      {label && intent && session.status === 'active' && (
        <div
          className="is-signal-row"
          onKeyDown={(e) => {
            if (!multiple || e.altKey || e.ctrlKey || e.metaKey) return
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault()
              advance(e.key === 'ArrowLeft' ? -1 : 1)
            }
          }}
        >
          <button
            type="button"
            className="is-confirmed"
            data-shift={active?.shift || undefined}
            data-advance={active?.advance || undefined}
            aria-label={tr('查看意图与槽位') + ' · ' + label + (status ? ' · ' + status : '')}
            onClick={inspect ?? (() => show(intent.id))}
          >
            <IntentGear
              locked={locked}
              run={active ? signal : undefined}
              phase={active?.shift ? 'shift' : 'hold'}
            />
            <b className="ellipsis" key={label}>
              {label}
            </b>
            {status && (
              <span className="ellipsis" key={signal}>
                {status}
              </span>
            )}
            <ArrowRight size={14} aria-hidden />
          </button>
          {multiple && (
            <button
              type="button"
              className="is-sibling"
              aria-label={tr('切换同轮意图') + ' · ' + (position + 1) + ' / ' + group.length}
              onClick={() => advance(1)}
              title={tr('切换同轮意图')}
            >
              <Repeat2 size={15} aria-hidden />
              {position + 1}/{group.length}
            </button>
          )}
        </div>
      )}
      {anchor && (
        <DeferredReplay session={session} state={state} anchor={anchor} close={() => show(undefined)} />
      )}
    </>
  )
}
