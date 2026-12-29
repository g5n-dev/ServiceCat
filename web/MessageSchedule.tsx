import { memo, createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Session, State, Intent, Message } from '../shared'
import { useT } from './i18n'
import { IntentChoice } from './intentChoice'
import { ParallelIntent } from './DialogueText'

import type { Schedule } from './scheduleEvidence'

export const RecordedSchedules = createContext<Map<string, Schedule> | undefined>(undefined)
type Renderer = typeof import('./IntentSchedule')
const Schedules = createContext<((message: string) => ReactNode) | undefined>(undefined)

export function MessageSchedules({
  session,
  state,
  byTurn,
  replay,
  children,
}: {
  session?: Session
  state: State
  byTurn: Map<string, Intent[]>
  replay: (message: string, source?: string) => void
  children: ReactNode
}) {
  const tr = useT()
  const choice = useContext(IntentChoice)
  const current = useContext(ParallelIntent)
  const many = useMemo(() => {
    for (const items of byTurn.values()) if (items.length > 1) return true
    return false
  }, [byTurn])
  const [view, set] = useState<Renderer | null>()
  useEffect(() => {
    if (!many || view) return
    let alive = true
    import('./IntentSchedule')
      .then((mod) => {
        if (alive) set(mod)
      })
      .catch(() => {
        if (alive) set(null)
      })
    return () => {
      alive = false
    }
  }, [many, session?.id])
  const indexed = useMemo(
    () => (session && many && view ? view.liveSchedules(byTurn, session.id, state) : undefined),
    [session?.id, byTurn, state.tasks, state.events, view, many],
  )
  // Keep a single schedule at the end of its own answer. Explicit turn
  // links only: an interleaved reply must never inherit another plan.
  const anchors = useMemo(() => {
    if (!many || !session) return
    const pinned = new Map<string, { input: Message; after: string; turn: number }>()
    let ordinal = 0
    for (const m of session.messages) {
      if (m.role === 'user') ordinal++
      if (m.role === 'user' && (byTurn.get(m.id)?.length ?? 0) > 1)
        pinned.set(m.id, { input: m, after: m.id, turn: ordinal })
      if (m.role === 'assistant' && m.turnId && pinned.has(m.turnId)) pinned.get(m.turnId)!.after = m.id
    }
    return new Map(
      Array.from(pinned.values(), ({ input, after, turn }) => [
        after,
        { input, turn, older: ordinal - turn >= 3 },
      ]),
    )
  }, [session?.messages, many, byTurn])
  function render(after: string) {
    const anchor = anchors?.get(after)
    if (!anchor) return null
    const message = anchor.input.id
    const schedule = indexed?.get(message)
    if (!view || !schedule)
      return view === null ? (
        <button type="button" className="subtle-link" onClick={() => replay(message)}>
          {tr('回放本轮')}
        </button>
      ) : null
    const live = !!choice && schedule.rows.some((r) => r.intent.id === current)
    return (
      <TurnPlan
        state={state}
        key={message}
        schedule={schedule}
        anchor={anchor}
        view={view}
        replay={replay}
        current={live ? current : undefined}
        choose={live ? choice.choose : undefined}
      />
    )
  }
  return (
    <RecordedSchedules.Provider value={indexed}>
      <Schedules.Provider value={many ? render : undefined}>{children}</Schedules.Provider>
    </RecordedSchedules.Provider>
  )
}

// A change in the current turn should not rebuild all the completed plans.
const TurnPlan = memo(function TurnPlan({
  state,
  anchor,
  schedule,
  view,
  current,
  choose,
  replay,
}: {
  state: State
  anchor: { input: Message; turn: number; older: boolean }
  schedule: Schedule
  view: Renderer
  current?: string
  choose?: (id: string) => void
  replay: (message: string, source?: string) => void
}) {
  const { input, turn, older } = anchor
  const message = input.id
  const plan = (
    <view.IntentSchedule
      state={state}
      schedule={schedule}
      input={input}
      selected={current}
      inspect={(r, dispatch) => {
        if (choose) choose(r.intent.id)
        else
          replay(
            message,
            dispatch
              ? r.dispatch?.key
              : (r.recognition ??
                  input.caseInfo?.registrations?.find((i) => i.intentId === r.intent.id)?.eventId ??
                  r.intent.id),
          )
      }}
      replay={() => replay(message)}
      locate={(key) => replay(message, key)}
    />
  )
  // Keep unresolved work expanded, even far back in a long history.
  if (older && !choose && !schedule.incomplete && schedule.rows.every((r) => r.status === 'completed'))
    return (
      <view.CompletedSchedule state={state} schedule={schedule} turn={turn} replay={() => replay(message)}>
        {plan}
      </view.CompletedSchedule>
    )
  return plan
})

export function MessageSchedule({ message }: { message: string }) {
  return useContext(Schedules)?.(message) ?? null
}
