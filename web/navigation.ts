import { useLayoutEffect, useState } from 'react'
import type { Session, State, Task } from '../shared'

type ApprovalVisit = {
  sessionId: string
  taskId: string
  messageId: string
  previous: string
  kind: 'session' | 'withdrawal' | 'request' | 'clarify'
}
// Only immutable references are stored. The current session journal must
// independently verify the order number, quote and customer messages.
export type QuoteLink = {
  id: string
  previous: string
  action: 'question' | 'task' | 'pending'
  request: string
  position: number
  taskId: string
  operation: NonNullable<Task['orderOperation']>
  createdAt: number
  capabilityId: string
  intentId: string
  question: string
  revision: string
  replyId: string
  lookupId: string
}
type Visit = {
  quote?: QuoteLink
  quoteFocus?: QuoteLink & { restored?: boolean }
  approval?: ApprovalVisit
  approvalFocus?: ApprovalVisit
  key: string
  owner: string
  previous?: string
  top?: number
  rail?: number
}
const drafts = new Map<string, Map<string, unknown>>()
let owner = ''
let currentEntry: { href: string; visit: Visit } | undefined

export function visit(): Visit | undefined {
  const value = history.state?.serviceCat
  if (!owner) return
  if (value?.owner === owner && typeof value.key === 'string') {
    currentEntry = { href: location.href, visit: value }
    return value as Visit
  }
  // Reopening the exact same fragment can clear history.state without a
  // hashchange. Keep the mounted page and its in-memory drafts through SSE.
  if (!value && currentEntry?.href === location.href) return currentEntry.visit
}

function stamp(previous?: string): Visit {
  return { key: crypto.randomUUID(), owner, previous }
}

export function startNavigation(account: string) {
  const scope = location.pathname + '/' + account
  if (scope !== owner) {
    drafts.clear()
    currentEntry = undefined
    owner = scope
  }
  const entry = visit()
  if (!entry || !history.state?.serviceCat)
    history.replaceState({ ...history.state, serviceCat: entry ?? stamp() }, '')
}

export function endNavigation() {
  owner = ''
  currentEntry = undefined
  drafts.clear()
  history.replaceState(null, '', location.pathname)
}

// The hash need not identify the conversation (filtered inbox, live calls
// and task links). Let the mounted reader publish the choice it rendered.
export function useVisibleSession(target: { current: string | undefined } | undefined, id?: string) {
  useLayoutEffect(() => {
    if (!target) return
    target.current = id
    return () => {
      target.current = undefined
    }
  }, [target, id])
}

// When there is no mounted reader, use the same default as the trace page.
export function latestSession(sessions: Session[], events: State['events']) {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const event = events.findLast((e) => byId.has(e.sessionId))
  return event ? byId.get(event.sessionId) : sessions[0]
}

function savePosition() {
  const current = visit()
  if (!current) return
  const top = document.querySelector('.content > .page')?.scrollTop || 0
  const rail = document.querySelector('.sidebar nav')?.scrollTop || 0
  if (!history.state?.serviceCat || top !== current.top || rail !== current.rail)
    history.replaceState({ ...history.state, serviceCat: { ...current, top, rail } }, '')
}

// Only link visits made under the same workspace and account.
export function navigateHash(hash: string, replace = false, newVisit = false) {
  const target = '#' + hash.replace(/^#/, '')
  if (location.hash === target && !newVisit) return
  const oldURL = location.href
  savePosition()
  const current = visit()
  if (replace) history.replaceState({ ...history.state, serviceCat: current ?? stamp() }, '', target)
  else
    history.pushState({ serviceCat: stamp(current ? location.hash || '#sessions' : undefined) }, '', target)
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }))
}

// Only an explicit jump from a pinned approval can offer a back action.
// A copied chat URL never acquires the task or its filters.
// Keep only opaque references in the account-scoped history entry. This
// survives a reload without copying customer text or reviving other drafts.
export function stampLink(
  entry: Visit,
  patch: Pick<Visit, 'approval' | 'approvalFocus' | 'quote' | 'quoteFocus'>,
) {
  history.replaceState({ ...history.state, serviceCat: { ...entry, ...patch } }, '')
}

export function openApprovalMessage(task: Task, messageId: string, kind: ApprovalVisit['kind'] = 'session') {
  const previous = location.hash
  const entry = visit()
  const pinned = previous.split('?')[0] === '#executions/' + encodeURIComponent(task.id)
  const source = { sessionId: task.sessionId, taskId: task.id, messageId, previous, kind }
  if (entry && pinned) stampLink(entry, { approvalFocus: source })
  openMessage(task.sessionId, messageId)
  const chat = visit()
  if (pinned && chat?.previous === previous) stampLink(chat, { approval: source })
}

export function fromApproval(sessionId: string, messageId: string, taskId?: string, tasks?: readonly Task[]) {
  const entry = visit()
  const source = entry?.approval
  return (
    source?.sessionId === sessionId &&
    source.messageId === messageId &&
    typeof source.previous === 'string' &&
    source.previous === entry?.previous &&
    source.previous.split('?')[0] === '#executions/' + encodeURIComponent(source.taskId) &&
    (!taskId || source.taskId === taskId) &&
    (!tasks || tasks.some((t) => t.id === source.taskId && t.sessionId === sessionId))
  )
}

// Consume once, after the originating panel remounts. A changed filter,
// a sibling task or another account must never inherit this focus request.
export function takeApprovalFocus(task: Task, area: 'detail' | 'path') {
  const entry = visit()
  const ref = entry?.approvalFocus
  if (
    !entry ||
    !ref ||
    ref.previous !== location.hash ||
    ref.taskId !== task.id ||
    ref.sessionId !== task.sessionId ||
    (ref.kind === 'withdrawal' || ref.kind === 'session') !== (area === 'detail')
  )
    return
  stampLink(entry, { approvalFocus: undefined })
  return ref
}

export function openMessage(sessionId: string, messageId: string) {
  navigateHash('sessions/' + encodeURIComponent(sessionId) + '?message=' + encodeURIComponent(messageId))
}

export function openVoicePath(sessionId: string, turnId?: string) {
  const query = new URLSearchParams({ view: 'path' })
  if (turnId) query.set('turn', turnId)
  navigateHash('trace/' + encodeURIComponent(sessionId) + '?' + query)
}
export function openPlanner(state: Pick<State, 'planners'>, agentId: string, voice = false) {
  const candidates = state.planners?.filter((p) => p.agentId === agentId) ?? []
  const bound =
    candidates.find((p) => p.channel === 'both' || p.channel === (voice ? 'voice' : 'chat')) ?? candidates[0]
  const query = new URLSearchParams({ tab: 'config', agent: agentId })
  navigateHash('planners/' + (bound?.id ?? 'new') + '?' + query)
}
export function openPlannerTrace(
  sessionId: string,
  turnId: string,
  id: string,
  step?: number,
  replace = false,
) {
  const query = new URLSearchParams({ tab: 'runs', session: sessionId, turn: turnId })
  if (step !== undefined) query.set('step', String(step))
  navigateHash('planners/' + encodeURIComponent(id) + '?' + query, replace)
}

export function useRestorePosition(key: string) {
  useLayoutEffect(() => {
    const { top, rail } = visit() ?? {}
    const sidebar = document.querySelector('.sidebar nav')
    const page = document.querySelector('.content > .page')
    if (sidebar && rail !== undefined) sidebar.scrollTop = rail
    if (page) page.scrollTop = top ?? 0
    // A lazy module or a list loaded from HTTP may fill its height later.
    const observer =
      page && top && page.scrollTop < top
        ? new MutationObserver(() => {
            page.scrollTop = top
            if (page.scrollTop >= top) observer?.disconnect()
          })
        : undefined
    if (page && observer) observer.observe(page, { childList: true, subtree: true })
    const timer = observer ? window.setTimeout(() => observer.disconnect(), 2000) : undefined
    // Debounce serialized scroll writes. In-app links also capture the
    // position synchronously, before moving to the next entry.
    let timerId: number | undefined
    const record = () => {
      if (visit()?.key === key) savePosition()
    }
    const onScroll = (event: Event) => {
      if (event.target !== page && event.target !== sidebar) return
      clearTimeout(timerId)
      timerId = window.setTimeout(record, 120)
    }
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('pagehide', record)
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('pagehide', record)
      clearTimeout(timerId)
      observer?.disconnect()
      clearTimeout(timer)
    }
  }, [key])
}

export function pageLink() {
  const current = visit()
  const session = current && drafts.get(current.key)?.get('voice.session')
  const [path, parameters] = location.hash.slice(1).split('?')
  const section = path.split('/')[0]
  if (typeof session === 'string' && ['voice', 'simulator'].includes(section))
    return (
      location.origin +
      location.pathname +
      '#' +
      section +
      '/' +
      encodeURIComponent(session) +
      (parameters ? '?' + parameters : '')
    )
  return location.origin + location.pathname + (location.hash || '#sessions')
}

// Form input is held only in this tab's memory. Never put customer text,
// credentials or editor contents in a URL or a serialized history entry.
export function useVisitState<T>(field: string, initial: T | (() => T)) {
  // During history traversal location changes before the old page unmounts.
  // An async response or input can still render that page in this gap.
  // Keep its draft bound to the visit that supplied the initial state.
  const [key] = useState(() => visit()?.key)
  const [state, set] = useState<T>(() => {
    const data = key ? drafts.get(key) : undefined
    if (data?.has(field)) return data.get(field) as T
    return typeof initial === 'function' ? (initial as () => T)() : initial
  })
  useLayoutEffect(() => {
    if (key && key === visit()?.key) seedVisitState(field, state)
  }, [key, field, state])
  return [state, set] as const
}

export function seedVisitState(field: string, value: unknown) {
  const key = visit()?.key
  if (!key || !owner) return
  let data = drafts.get(key)
  if (!data) {
    data = new Map()
    drafts.set(key, data)
    if (drafts.size > 60) drafts.delete(drafts.keys().next().value!)
  }
  data.set(field, value)
}

// Return a result to the visit that opened an editor. Read the latest draft,
// not a snapshot taken when leaving the page. Never recreate an evicted visit
// or a draft from before a reload, tenant switch or logout.
export function updateVisitState<T>(key: string, field: string, update: (previous: T) => T) {
  const data = drafts.get(key)
  if (data?.has(field)) data.set(field, update(data.get(field) as T))
}

// Only read the current visit. A guide can carry the current candidate into
// an evaluation without serializing the editor buffer into the URL.
export function currentDraft<T>(field: string): T | undefined {
  const key = visit()?.key
  return key ? (drafts.get(key)?.get(field) as T | undefined) : undefined
}
