import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Session, State, Intent } from '../shared'
import { latestIntent } from './intentReading'
import { mentionIndex, spokenOrders, type Mention } from './dialogueEntities'
import { SlotReplay, ParallelIntent, Annotations } from './DialogueText'
import { MessageSchedules } from './MessageSchedule'
import { IntentChoice } from './intentChoice'
import { DeferredReplay } from './IntentSignals'
import { api, type PageProps } from './ui'
import { usePreferences, useSignalMotion } from './Preferences'

const noEntries: Mention[] = []

export function DialogueScope({
  session,
  user,
  state,
  onNavigate,
  children,
  live,
}: {
  session?: Session
  state: State
  onNavigate?: () => void
  user: PageProps['user']
  children: ReactNode
  live?: boolean
}) {
  const { rules } = state
  const [picked, choose] = useState<{ session?: string; id: string }>()
  const [target, review] = useState<{
    session: string
    message: string
    intent?: string
    field?: string
    source?: string
  }>()
  const choice = useMemo(
    () => ({
      id: picked && picked.session === session?.id ? picked.id : '',
      choose: (id: string) => choose({ session: session?.id, id }),
    }),
    [picked, session?.id],
  )
  useEffect(() => {
    review(undefined)
    choose(undefined)
  }, [session?.id])
  const replay = useCallback(
    (message: string, source?: string) => {
      if (session?.id) review({ session: session.id, message, source })
    },
    [session?.id],
  )
  const { entityMarks: enabled } = usePreferences()
  const motion = useSignalMotion()
  const allowed = enabled && (user?.role === 'admin' || user?.role === 'operator')
  const [nodes, set] = useState<Mention[]>(noEntries)
  const visible = allowed && !!session
  useEffect(() => {
    if (!visible) return
    const abort = new AbortController()
    api<Mention[]>('/knowledge/ontology/mentions', undefined, undefined, abort.signal)
      .then((entries) => {
        if (!abort.signal.aborted && Array.isArray(entries)) set(entries)
      })
      .catch(() => {}) // Optional vocabulary. Recorded slots remain usable offline.
    return () => abort.abort()
  }, [visible, user?.id])
  const index = useMemo(() => mentionIndex(allowed ? nodes : noEntries), [allowed, nodes])
  const names = useMemo(() => new Map(rules.map((r) => [r.id, r.name])), [rules])
  const byTurn = useMemo(() => {
    const map = new Map<string, Intent[]>()
    for (const intent of session?.intents ?? []) {
      if (!intent.messageId) continue
      const items = map.get(intent.messageId) ?? []
      items.push(intent)
      map.set(intent.messageId, items)
    }
    return map
  }, [session?.intents])
  const parallel = useMemo(() => {
    if (!live || !session) return
    const last = latestIntent(session)
    if (!last?.messageId || last.status === 'provisional') return
    const plans = byTurn.get(last.messageId)
    if (!plans || plans.length < 2) return
    if (plans.some((i) => i.id === choice.id)) return choice.id
    return spokenOrders(plans, session.messages.findLast((m) => m.id === last.messageId)?.text)[0].id
  }, [byTurn, live, session?.messages, choice.id])
  const last = useRef<{ id?: string; length: number; tail?: string; streaming?: Set<string> }>({ length: 0 })
  const fresh = useMemo(() => {
    const result = new Set<string>()
    const before = last.current
    if (!enabled || !motion || !live || !session || before.id !== session.id) return result
    const messages = session.messages
    if (messages.length - before.length > 3 || messages[before.length - 1]?.id !== before.tail) return result
    // A streaming row is already mounted when its final text arrives. Only
    // the settled text can be marked. Never animate the intermediate code.
    if (before.streaming?.size) {
      for (const message of messages) {
        if (!message.streaming && !message.interrupted && before.streaming.has(message.id))
          result.add(message.id)
      }
    }
    for (let i = before.length; i < messages.length; i++) {
      if (!messages[i].streaming && !messages[i].interrupted) result.add(messages[i].id)
    }
    return result
  }, [session?.id, session?.messages, live, enabled, motion])
  useLayoutEffect(() => {
    last.current = {
      id: session?.id,
      length: session?.messages.length ?? 0,
      tail: session?.messages.at(-1)?.id,
      streaming: live ? new Set(session?.messages.filter((m) => m.streaming).map((m) => m.id)) : undefined,
    }
  }, [session?.id, session?.messages, live])
  const entries = useMemo(
    () => ({ index, byTurn, names, fresh, enabled }),
    [index, byTurn, names, fresh, enabled],
  )
  return (
    <Annotations.Provider value={entries}>
      <IntentChoice.Provider value={choice}>
        <SlotReplay.Provider
          value={(i, field) => {
            const message = i.messageId
            if (!session || !message || !byTurn.get(message)?.includes(i)) return
            return () => review({ session: session.id, message, intent: i.id, field })
          }}
        >
          <ParallelIntent.Provider value={parallel}>
            <MessageSchedules session={session} state={state} byTurn={byTurn} replay={replay}>
              {children}
            </MessageSchedules>
          </ParallelIntent.Provider>
        </SlotReplay.Provider>
        {session && target?.session === session.id && (
          <DeferredReplay
            session={session}
            state={state}
            focus={target.message}
            recognition={target.intent}
            source={target.source}
            atEnd={!target.source && !target.intent}
            field={target.field}
            onNavigate={onNavigate}
            close={() => review(undefined)}
          />
        )}
      </IntentChoice.Provider>
    </Annotations.Provider>
  )
}
