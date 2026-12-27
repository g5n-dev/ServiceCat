import { useT } from './i18n'
import { PreferencesProvider } from './Preferences'
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from 'react'
import type { State } from '../shared'
import type { Identity } from './workspaceIdentity'
import type { PublicVoice, User, Token } from '../workspaceContracts'
import { api, ApiError, apiRoot, failed, Notices, tenantPrefix } from './ui'
import { ChallengeProvider } from './challengeHub'
import { endNavigation, startNavigation } from './navigation'
import { clearSessionMemory } from './sessionMemory'

// A deployment may remove an older chunk. Reload the document only when
// requested, so the browser can read the current asset manifest.
function ReloadEntry() {
  const tr = useT()
  return (
    <div className="splash connection-retry" role="alert">
      {tr('操作未成功，请稍后重试')}
      <button className="btn" onClick={() => window.location.reload()}>
        {tr('刷新页面')}
      </button>
    </div>
  )
}
const unavailable = () => ({ default: ReloadEntry })
const Login = lazy(() => import('./Access').then((m) => ({ default: m.Login }), unavailable))
const Desk = lazy(() => import('./Access').then((m) => ({ default: m.Desk }), unavailable))
const Customer = lazy(() => import('./Customer').then((m) => ({ default: m.Customer }), unavailable))

const quietLimit = 35_000 // Allow three missed 10-second heartbeats.
type Row = Record<string, unknown>
const record = (value: unknown): value is Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown) => Array.isArray(value) && value.every((s) => typeof s === 'string')
const rows = (value: unknown, check: (item: Row) => boolean) =>
  Array.isArray(value) && value.every((item) => record(item) && check(item))
const keyed = (item: Row) => typeof item.id === 'string' && !!item.id

function decode(event: MessageEvent): unknown {
  try {
    return JSON.parse(event.data)
  } catch {
    return undefined
  }
}

// Validate the wire shape before enqueueing React state updates. Customer and
// help desk projections intentionally omit private staff fields.
type WorkspaceState = State & { voice?: PublicVoice }
function validFrame(data: unknown, role: User['role'], snapshot: boolean): data is WorkspaceState {
  if (!record(data)) return false
  const staff = role === 'admin' || role === 'operator'
  const sessions = rows(
    data.sessions,
    (s) =>
      keyed(s) &&
      typeof s.name === 'string' &&
      typeof s.status === 'string' &&
      typeof s.channel === 'string' &&
      (!staff || rows(s.intents, (i) => keyed(i) && typeof i.type === 'string' && record(i.entities))) &&
      rows(
        s.messages,
        (m) =>
          keyed(m) &&
          typeof m.role === 'string' &&
          typeof m.text === 'string' &&
          (m.attachments === undefined ||
            rows(m.attachments, (a) => typeof a.url === 'string' && typeof a.mime === 'string')) &&
          (m.card === undefined ||
            (record(m.card) && rows(m.card.blocks, (b) => typeof b.type === 'string'))),
      ),
  )
  if (!sessions) return false
  if (role === 'customer')
    return (
      Object.keys(data).every((k) => k === 'sessions' || k === 'voice') &&
      record(data.voice) &&
      (data.voice.mode === 'semantic' || data.voice.mode === 'off' || data.voice.mode === 'immediate') &&
      typeof data.voice.asr === 'boolean' &&
      typeof data.voice.tts === 'boolean'
    )
  if (!rows(data.tasks, (t) => keyed(t) && typeof t.sessionId === 'string' && typeof t.status === 'string'))
    return false
  if (!staff) return Object.keys(data).every((k) => k === 'sessions' || k === 'tasks')
  if (
    !rows(
      data.events,
      (e) => keyed(e) && typeof e.type === 'string' && typeof e.sessionId === 'string' && record(e.data),
    )
  )
    return false
  if (snapshot || 'settings' in data) {
    if (!record(data.settings) || typeof data.settings.workspace !== 'string') return false
  }
  if (snapshot || 'policy' in data) {
    if (
      !record(data.policy) ||
      typeof data.policy.minConfidence !== 'number' ||
      typeof data.policy.approval !== 'string' ||
      typeof data.policy.allowInterrupt !== 'boolean' ||
      typeof data.policy.allowPredict !== 'boolean'
    )
      return false
  }
  if (snapshot || 'interruption' in data) {
    const config = data.interruption
    if (
      !record(config) ||
      !strings(config.backchannels) ||
      !strings(config.corrections) ||
      !strings(config.stops)
    )
      return false
  }
  for (const key of [
    'agents',
    'rules',
    'capabilities',
    'flows',
    'versions',
    'models',
    'evaluations',
    'cards',
  ]) {
    if (!snapshot && !(key in data)) continue
    if (
      !rows(data[key], (item) => {
        if (!keyed(item)) return false
        if (key === 'agents') return typeof item.name === 'string' && strings(item.capabilityIds)
        if (key === 'rules') return typeof item.type === 'string' && strings(item.keywords)
        if (key === 'flows') return rows(item.nodes, keyed) && rows(item.edges, keyed)
        if (key === 'cards') return record(item.draft) && Array.isArray(item.draft.blocks)
        if (key === 'evaluations') return typeof item.text === 'string' && typeof item.expected === 'string'
        if (key === 'versions') return record(item.policy) && Array.isArray(item.agents)
        return typeof item.name === 'string'
      })
    )
      return false
  }
  if (
    'badCases' in data &&
    !rows(data.badCases, (c) => keyed(c) && typeof c.text === 'string' && typeof c.expected === 'string')
  )
    return false
  if (
    'policyReports' in data &&
    !rows(
      data.policyReports,
      (r) =>
        keyed(r) &&
        record(r.baseline) &&
        record(r.candidate) &&
        record(r.live) &&
        record(r.next) &&
        typeof r.at === 'number',
    )
  )
    return false
  return ['orders', 'modelUsage'].every((key) => !(key in data) || rows(data[key], keyed))
}

function validTokens(data: unknown): data is Token[] {
  return rows(
    data,
    (item) =>
      typeof item.sessionId === 'string' &&
      typeof item.messageId === 'string' &&
      typeof item.text === 'string',
  )
}

function merge<T extends { id: string }>(rows: T[] = [], changes: T[] = []) {
  if (!changes.length) return rows
  const updates = new Map(changes.map((row) => [row.id, row]))
  const next = rows.map((row) => {
    const fresh = updates.get(row.id)
    if (fresh) updates.delete(row.id)
    return fresh || row
  })
  return [...Array.from(updates.values()).reverse(), ...next]
}
function ConnectionNotice({
  retry,
  problem,
  inline,
}: {
  retry: () => void
  problem?: string
  inline?: boolean
}) {
  const tr = useT()
  return (
    <div className={inline ? 'reconnect-strip' : 'splash connection-retry'} role="status">
      <span>{tr(problem || (inline ? '实时更新已暂停' : '无法连接 ServiceCat，正在重试'))}</span>
      <button className={inline ? '' : 'btn'} onClick={retry}>
        {tr(problem ? '重试' : '重新连接')}
      </button>
    </div>
  )
}

export function Workspace({ Studio, Loading }: { Studio: ComponentType<Identity>; Loading: ComponentType }) {
  const [user, identify] = useState<User | null>()
  const [state, set] = useState<WorkspaceState>()
  const [online, connect] = useState(true)
  const [problem, warn] = useState('')
  const [epoch, retry] = useState(0)
  const customer = apiRoot.endsWith('/client')
  const failures = useRef(0)
  function reconnect() {
    warn('')
    retry((n) => n + 1)
  }
  const exit = () => {
    clearSessionMemory()
    endNavigation()
    identify(null)
    set(undefined)
    failures.current = 0
  }
  const [leaving, setLeaving] = useState(false)
  const logout = () => {
    if (leaving) return
    setLeaving(true)
    void api('/auth/logout', {}, 'POST', AbortSignal.timeout(15000))
      .then(exit)
      .catch(failed)
      .finally(() => setLeaving(false))
  }
  useEffect(() => {
    if (user === null) return
    let open = true
    let source: EventSource | undefined
    let timer: number | undefined
    let ready = false
    let lastSeen = 0
    const controller = new AbortController()
    function checkLiveness() {
      if (!open || !ready || document.hidden) return
      const remaining = quietLimit - (performance.now() - lastSeen)
      if (remaining <= 0) interrupted()
      else timer = window.setTimeout(checkLiveness, remaining)
    }
    function visibilityChanged() {
      if (!open || !ready) return
      clearTimeout(timer)
      // Background tabs may be frozen. Give a resumed stream a full interval.
      lastSeen = performance.now()
      checkLiveness()
    }
    function interrupted() {
      if (!open) return
      open = false
      source?.close()
      controller.abort()
      connect(false)
      clearTimeout(timer)
      const delay = Math.min(15000, 1000 * 2 ** Math.min(4, failures.current++))
      timer = window.setTimeout(reconnect, delay)
      window.addEventListener('online', reconnect, { once: true })
    }
    async function start() {
      timer = window.setTimeout(interrupted, 12000)
      // Verify the returning identity before merging a new snapshot with open drafts.
      if (!user || epoch > 0) {
        try {
          const result = await api<{ user?: User }>('/auth/me', undefined, undefined, controller.signal)
          if (!open) return
          if (!user) {
            clearTimeout(timer)
            connect(true)
            identify(result.user || null)
            return
          }
          if (user.id !== result.user?.id || user.role !== result.user.role) {
            clearTimeout(timer)
            exit()
            return
          }
        } catch (error) {
          if (!open) return
          if (tenantPrefix && error instanceof ApiError && error.status === 404) {
            clearTimeout(timer)
            if (user) {
              clearSessionMemory()
              endNavigation()
              set(undefined)
              identify(undefined)
            }
            warn(error.message)
            return
          }
          interrupted()
          return
        }
      }
      if (!user || !open) return
      if (!location.hash && (user.role === 'admin' || user.role === 'operator'))
        history.replaceState(history.state, '', '#overview')
      startNavigation(user.id + '/' + user.role)
      source = new EventSource(apiRoot + '/events')
      document.addEventListener('visibilitychange', visibilityChanged)
      source.addEventListener('heartbeat', () => {
        if (open && ready) lastSeen = performance.now()
      })
      source.addEventListener('challenges', () => {
        if (open && ready) window.dispatchEvent(new Event('studio-challenges'))
      })
      source.addEventListener('snapshot', (event) => {
        if (!open) return
        const snapshot = decode(event)
        if (!validFrame(snapshot, user.role, true)) return interrupted()
        ready = true
        if (failures.current) window.dispatchEvent(new Event('studio-challenges'))
        visibilityChanged()
        failures.current = 0
        set(snapshot)
        connect(true)
      })
      source.addEventListener('patch', (event) => {
        if (!open) return
        const diff = decode(event)
        if (!ready || !validFrame(diff, user.role, false)) return interrupted()
        lastSeen = performance.now()
        set((old) => {
          if (!old) return old
          const seen = new Set(old.events?.slice(-diff.events?.length || -1).map((e) => e.id))
          return {
            ...old,
            ...diff,
            sessions: merge(old.sessions, diff.sessions),
            tasks: merge(old.tasks, diff.tasks),
            events: [
              ...(old.events || []),
              ...(diff.events || []).filter((e: { id: string }) => !seen.has(e.id)),
            ].slice(-3000),
          }
        })
      })
      source.addEventListener('tokens', (event) => {
        if (!open) return
        const updates = decode(event)
        if (!ready || !validTokens(updates)) return interrupted()
        lastSeen = performance.now()
        set(
          (old) =>
            old && {
              ...old,
              sessions: old.sessions.map((s) => {
                const update = updates.find((t) => t.sessionId === s.id)
                if (!update) return s
                return {
                  ...s,
                  messages: s.messages.map((m) =>
                    m.id === update.messageId && m.streaming ? { ...m, text: update.text } : m,
                  ),
                }
              }),
            },
        )
      })
      source.addEventListener('expired', () => {
        if (!open) return
        open = false
        clearTimeout(timer)
        source?.close()
        exit()
      })
      source.onerror = interrupted
    }
    if (!problem) void start()
    return () => {
      open = false
      controller.abort()
      source?.close()
      clearTimeout(timer)
      window.removeEventListener('online', reconnect)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [user, epoch, problem])
  const account = tenantPrefix + '/' + (user?.id || 'guest')
  // The guest and the returning account can prefer different languages.
  // Avoid displaying the guest's language before identity is known.
  if (user === undefined && online && !problem)
    return (
      <div className="splash" role="status">
        ServiceCat
      </div>
    )
  if (problem || user === undefined || (user && !state))
    return (
      <PreferencesProvider key={account} account={account}>
        {problem || !online ? <ConnectionNotice problem={problem} retry={reconnect} /> : <Loading />}
      </PreferencesProvider>
    )
  if (!user || !state)
    return (
      <PreferencesProvider key={account} account={account}>
        <Suspense fallback={<Loading />}>
          <Login
            customer={customer}
            onLogin={(identity) => {
              connect(true)
              identify(identity)
            }}
          />
        </Suspense>
      </PreferencesProvider>
    )
  const props = { state, user, online, logout, leaving }
  return (
    <PreferencesProvider key={account} account={account}>
      {!online && <ConnectionNotice inline retry={reconnect} />}
      {user.role === 'customer' ? (
        state.voice && (
          <Suspense fallback={<Loading />}>
            <Customer {...props} state={{ sessions: state.sessions, voice: state.voice }} />
          </Suspense>
        )
      ) : (
        <ChallengeProvider manager={user.role !== 'agent'}>
          {user.role === 'agent' ? (
            <Suspense fallback={<Loading />}>
              <Desk {...props} />
            </Suspense>
          ) : (
            <Studio {...props} />
          )}
        </ChallengeProvider>
      )}
      <Notices />
    </PreferencesProvider>
  )
}
