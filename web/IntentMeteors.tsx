import { useT } from './i18n'
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, Clock3, ScanLine, Sparkles, TriangleAlert, X, type LucideIcon } from 'lucide-react'
import type { Intent, Session, State } from '../shared'
import { tenantPrefix } from './ui'
import { usePreferences } from './Preferences'
import { animateMeteor } from './meteorParticles'
import './meteors.css'

// Storage can be unavailable (private mode, disabled cookies). Keep the
// preference for the mounted view instead of throwing on read or write.
function readSwitch(key: string, defaultOn: boolean) {
  try {
    const value = localStorage.getItem(key)
    return defaultOn ? value !== 'off' : value === 'on'
  } catch {
    return defaultOn
  }
}

export function useDisplaySwitch(name: string, user?: string, defaultOn = false) {
  const key = 'servicecat.' + name + '.' + (tenantPrefix || 'default') + '.' + user
  const [enabled, set] = useState(() => readSwitch(key, defaultOn))
  useEffect(() => {
    function sync(e: StorageEvent) {
      // A null key means the storage was cleared; re-sync from the defaults.
      if (e.key === key || e.key === null) set(readSwitch(key, defaultOn))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key, defaultOn])
  function toggle() {
    try {
      localStorage.setItem(key, enabled ? 'off' : 'on')
    } catch {
      // Storage can be denied. Keep the preference for the mounted view.
    }
    set(!enabled)
  }
  return { enabled, toggle }
}

export function useIntentEffect(user?: string) {
  return useDisplaySwitch('intent-effects', user, true)
}

export function EffectSwitch({
  enabled,
  toggle,
  label = '意图流星',
  icon: Icon = Sparkles,
  description,
}: ReturnType<typeof useIntentEffect> & {
  label?: string
  icon?: LucideIcon
  description?: string
}) {
  const tr = useT()
  const tip = useId()
  const [dismissed, dismiss] = useState(false)
  return (
    <>
      <button
        className="meteor-switch"
        type="button"
        aria-label={tr(label)}
        aria-describedby={description ? tip : undefined}
        onPointerEnter={() => dismiss(false)}
        onFocus={() => dismiss(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') dismiss(true)
        }}
        role="switch"
        aria-checked={enabled}
        onClick={toggle}
      >
        <Icon size={16} aria-hidden />
        {tr(label)}
        <i aria-hidden="true" className="switch-track" />
      </button>
      {description && (
        <span id={tip} className="meteor-tip" role="tooltip" data-dismissed={dismissed}>
          {description}
        </span>
      )}
    </>
  )
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
function subscribeMotion(notify: () => void) {
  reducedMotion.addEventListener('change', notify)
  return () => reducedMotion.removeEventListener('change', notify)
}
export function useReducedMotion() {
  return useSyncExternalStore(subscribeMotion, () => reducedMotion.matches)
}

export type MeteorSignal = {
  id: string
  label: string
  phase: string
  score?: number
  icon?: LucideIcon
  key: string
  lane: number
  expires: number
  emergedAt?: number
}
const phase = (i: Intent) =>
  i.status === 'partial'
    ? '部分完成'
    : i.status === 'uncertain'
      ? '待核实'
      : i.status === 'provisional'
        ? '预测'
        : i.status === 'cancelled'
          ? '已撤回'
          : i.status === 'missing'
            ? '待补充'
            : i.status === 'blocked'
              ? '已拦截'
              : i.status === 'waiting_approval'
                ? '待审批'
                : i.status === 'failed'
                  ? '失败'
                  : i.status === 'completed'
                    ? '已完成'
                    : i.status === 'executing'
                      ? '执行中'
                      : '已识别'
function mark(i: Intent) {
  return i.type + '~' + phase(i)
}
// Only diff the recent intent window. Historical turns loaded from a snapshot
// must not be replayed when navigating to another conversation or enabling effects.
function snapshot(s?: Session) {
  return { id: s?.id, seen: new Map(s?.intents.slice(-12).map((i) => [i.id, mark(i)])) }
}
export function IntentMeteors({
  session,
  state,
  compact = false,
}: {
  session?: Session
  state: State
  compact?: boolean
}) {
  const particles = usePreferences().soundStyle === 'particles' && !compact
  const reduced = useReducedMotion()

  const seen = useRef(snapshot(session))
  const serial = useRef(0)
  const style = useRef(particles)
  const [items, show] = useState<MeteorSignal[]>([])
  useEffect(() => {
    const before = seen.current
    seen.current = snapshot(session)
    if (!session || (before.id && session.id !== before.id) || style.current !== particles) {
      style.current = particles
      show([])
      return
    }
    const updates = session.intents
      .slice(-12)
      .filter((i) => i.type !== 'unknown' && before.seen.get(i.id) !== mark(i))
    if (!updates.length) return
    const now = Date.now()
    const next = updates.map((i) => ({
      id: i.id,
      label: state.rules.find((r) => r.type === i.type)?.name || i.type,
      score: Math.round(i.confidence * 100),
      phase:
        i.status === 'failed' &&
        state.tasks.some((t) => t.intentId === i.id && t.sessionId === session.id && t.status === 'uncertain')
          ? '待核实'
          : phase(i),
      key: i.id + '-' + ++serial.current,
      lane: (serial.current - 1) % (compact ? 2 : 3),
      expires: now + (i.status === 'cancelled' ? 1450 : 3350),
      emergedAt: now,
    }))
    show((previous) => {
      let list = previous.filter((x) => x.expires > now)
      for (const item of next) {
        if (item.phase === '已撤回' && !list.some((x) => x.id === item.id)) continue
        const prior = list.find((x) => x.id === item.id)
        list = [
          ...list.filter((x) => x.id !== item.id && x.lane !== item.lane),
          { ...item, emergedAt: prior?.emergedAt ?? item.emergedAt },
        ]
      }
      return list
    })
  }, [session?.intents, session?.id, compact, particles])
  useMeteorExpiry(items, show)
  return <MeteorTrack compact={compact} items={items} particles={particles} reduced={reduced} />
}

export function useMeteorExpiry(
  items: MeteorSignal[],
  show: React.Dispatch<React.SetStateAction<MeteorSignal[]>>,
) {
  useEffect(() => {
    if (!items.length) return
    const timer = window.setTimeout(
      () => show((list) => list.filter((x) => x.expires > Date.now())),
      Math.max(1, Math.min(...items.map((x) => x.expires)) - Date.now() + 10),
    )
    return () => clearTimeout(timer)
  }, [items, show])
}

export function MeteorTrack({
  compact,
  items,
  particles,
  reduced,
}: {
  compact: boolean
  items: MeteorSignal[]
  particles: boolean
  reduced: boolean
}) {
  return (
    <div className={'meteors' + (compact ? ' meteors-compact' : '')} aria-hidden="true">
      {items.map((item) => (
        <Meteor key={item.key} item={item} particles={particles} reduced={reduced} />
      ))}
    </div>
  )
}

function Meteor({ item, particles, reduced }: { item: MeteorSignal; particles: boolean; reduced: boolean }) {
  const tr = useT()
  const anchor = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!particles || reduced || item.emergedAt === undefined || !anchor.current) return
    return animateMeteor(anchor.current, item.emergedAt, item.expires)
  }, [item.emergedAt, item.expires, particles, reduced])
  const pending = item.phase === '预测'
  const Icon =
    item.icon ??
    (pending
      ? ScanLine
      : ['已撤回', '已打断', '处理已停止'].includes(item.phase)
        ? X
        : ['待审批', '待补充', '执行中', '部分完成', '待核实'].includes(item.phase)
          ? Clock3
          : ['已拦截', '失败'].includes(item.phase)
            ? TriangleAlert
            : Check)
  return (
    <div ref={anchor} className={'meteor lane-' + item.lane} data-phase={item.phase}>
      <div className="meteor-path">
        <i />
        <i />
        <i />
        <span className="meteor-chip">
          <Icon size={14} />
          <strong className="ellipsis">{item.label}</strong>
          {item.phase && <span>{tr(item.phase)}</span>}
          {pending && item.score !== undefined && <small>{item.score}%</small>}
        </span>
      </div>
    </div>
  )
}
