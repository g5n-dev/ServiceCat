import { ChevronRight, ArrowRight } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Intent, Session, State } from '../shared'
import { useT } from './i18n'
import { primaryOrderField } from './dialogueEntities'
import { locksIntent, reading, slotHistory } from './dialogueTimeline'
import { livePath, savedPath } from './intentPath'
import { displayReading } from './SignalValues'
import { IntentGear, SignalWheel, pathItem, slotItem } from './IntentDials'
import { useSlotTrail } from './useSlotTrail'
import { useSignalMotion } from './Preferences'

type Props = { session: Session; state: State; intent?: Intent; live: boolean; open: () => void }
type Movement = {
  key: string
  phase: 'shift' | 'lock' | 'hold' | 'advance'
  from?: string
  sibling?: boolean
}

export function IntentInspector({ session, state, intent, live, open }: Props) {
  const tr = useT()
  const enabled = useSignalMotion()
  const archived = intent && savedPath(session, intent)
  const track = useMemo(
    () =>
      intent
        ? livePath(state.events, state.tasks, session.id, intent.id, archived).map((p) =>
            pathItem(p, state, tr),
          )
        : [],
    [session.id, intent?.id, state.events, state.tasks, state.capabilities, tr, archived],
  )
  const slots = useMemo(
    () =>
      intent
        ? slotHistory(session, state.events, intent).map(({ key, change }) => slotItem(change, key, tr))
        : [],
    [session.id, session.intents, session.messages, state.events, intent, tr],
  )
  const pending = intent?.status === 'provisional'
  const locked = locksIntent(intent)
  const prev = useRef<
    | { session: string; label: string; type: string; key: string; locked: boolean; message?: string }
    | undefined
  >(undefined)
  const [move, shift] = useState<Movement>()
  const [tick, turn] = useState('')
  const [node, show] = useState<string>()
  const [slot, displaySlot] = useState<string>()
  const selected = track.find((item) => item.key === node)
  const tested = selected?.field
  const label = intent ? displayReading(reading(intent), state, tr) : ''
  const type = intent?.inquiryFor ? 'inquiry/' + intent.inquiryFor : (intent?.type ?? '')
  const input = session.messages.findLast((m) => m.role === 'user')
  const held = !!intent?.messageId && !!input && intent.messageId !== input.id && live
  const draft = session.intents.at(-1)
  const undecided = live && locked && draft?.status === 'provisional' && draft.type === 'unknown'
  const signal = [
    intent?.id,
    intent?.revision,
    intent?.status,
    track.at(-1)?.key,
    held ? input?.id : '',
    undecided ? draft.id : '',
  ].join('/')
  useLayoutEffect(() => {
    const last = prev.current
    prev.current = { session: session.id, label, type, key: signal, locked, message: intent?.messageId }
    if (!live || !last || last.session !== session.id || !type || last.key === signal) return
    const phase =
      last.type && last.type !== type && last.type !== 'unknown' && type !== 'unknown'
        ? 'shift'
        : locked && !last.locked
          ? 'lock'
          : locked
            ? 'hold'
            : 'advance'
    shift({
      key: signal,
      phase,
      from: phase === 'shift' ? last.label : undefined,
      sibling: !!last.message && last.message === intent?.messageId,
    })
    turn('')
  }, [session.id, signal, live, type, label, locked])
  const movement = move?.key === signal && live ? move : undefined
  const phase = movement?.phase ?? (tick ? 'advance' : undefined)
  const previous = movement?.from && movement.from !== label ? movement.from : undefined
  const dispatch = selected?.dispatchId
    ? state.tasks.find(
        (t) => t.id === selected.dispatchId && t.intentId === intent?.id && t.sessionId === session.id,
      )
    : undefined
  const trail = useSlotTrail({
    actor: intent,
    dispatch,
    token:
      live && locked && slot && (movement || tick)
        ? dispatch
          ? 'call/' + node
          : !held && !undecided && input?.id === intent?.messageId
            ? 'field/' + slot
            : undefined
        : undefined,
  })
  return (
    <div
      ref={trail}
      className="ig-inspector"
      hidden={!intent}
      data-transition={movement?.phase}
      data-locked={locked}
    >
      {intent && (
        <>
          <button type="button" className="intent-title ig-title" onClick={open}>
            <IntentGear locked={locked} pending={pending} run={tick || movement?.key} phase={phase} />
            <span>
              {(held || undecided) && <small>{tr('上次识别')}</small>}
              <span className="ig-name">
                <b key={type} data-rise={(enabled && !!previous) || undefined}>
                  {label}
                </b>
                {enabled && previous && (
                  <i key={movement?.key} className="ig-leaving" aria-hidden data-value={previous} />
                )}
              </span>
              <code>{intent.type}</code>
            </span>
            <ChevronRight size={14} />
          </button>
          {previous && (
            <div className="is-swap">
              <span>{tr(pending ? '预判变化' : movement?.sibling ? '切换查看' : '意图切换')}</span>
              <s>{previous}</s>
              <ArrowRight size={12} aria-hidden />
              <b>{label}</b>
            </div>
          )}
        </>
      )}
      <div className="ig-stack">
        <SignalWheel
          kind="flow"
          flowName={archived?.name}
          items={track}
          live={live}
          onMove={turn}
          onDisplay={show}
        />
        <SignalWheel
          kind="slots"
          items={slots}
          onDisplay={displaySlot}
          live={live}
          onMove={turn}
          tested={tested}
          preferred={primaryOrderField(intent, selected?.capabilityId)}
          fields={intent?.entities}
        />
      </div>
    </div>
  )
}
