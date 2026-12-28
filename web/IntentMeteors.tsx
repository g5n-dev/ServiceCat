import { useT } from './i18n'
import { useEffect, useRef, useState } from 'react'
import { Check, Clock3, ScanLine, Sparkles, TriangleAlert, X } from 'lucide-react'
import type { Intent, Session, State } from '../shared'
import { tenantPrefix } from './ui'
import './meteors.css'

export function useIntentEffect(user?: string) {
  const key = 'servicecat.intent-effects.' + (tenantPrefix || 'default') + '.' + user
  const [enabled, set] = useState(() => localStorage.getItem(key) !== 'off')
  useEffect(() => {
    function sync(e: StorageEvent) {
      if (e.key === key) set(e.newValue !== 'off')
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])
  function toggle() {
    localStorage.setItem(key, enabled ? 'off' : 'on')
    set(!enabled)
  }
  return { enabled, toggle }
}
export function EffectSwitch({ enabled, toggle }: ReturnType<typeof useIntentEffect>) {
  const tr = useT()

  return (
    <button
      className="meteor-switch"
      type="button"
      aria-label={tr('意图流星')}
      role="switch"
      aria-checked={enabled}
      onClick={toggle}
    >
      <Sparkles size={16} />
      {tr('意图流星')}
      <i aria-hidden="true" className="switch-track" />
    </button>
  )
}

type Signal = {
  id: string
  label: string
  phase: string
  score: number
  key: string
  lane: number
  expires: number
}
const phase = (i: Intent) =>
  i.status === 'provisional'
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
  const tr = useT()

  const seen = useRef(snapshot(session))
  const serial = useRef(0)
  const [items, show] = useState<Signal[]>([])
  useEffect(() => {
    const before = seen.current
    seen.current = snapshot(session)
    if (!session || (before.id && session.id !== before.id)) {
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
      phase: phase(i),
      key: i.id + '-' + ++serial.current,
      lane: (serial.current - 1) % (compact ? 2 : 3),
      expires: now + (i.status === 'cancelled' ? 1450 : 3350),
    }))
    show((previous) => {
      let list = previous.filter((x) => x.expires > now)
      for (const item of next) {
        if (item.phase === '已撤回' && !list.some((x) => x.id === item.id)) continue
        list = [...list.filter((x) => x.id !== item.id && x.lane !== item.lane), item]
      }
      return list
    })
  }, [session?.intents, session?.id, compact])
  useEffect(() => {
    if (!items.length) return
    const timer = window.setTimeout(
      () => show((list) => list.filter((x) => x.expires > Date.now())),
      Math.max(1, Math.min(...items.map((x) => x.expires)) - Date.now() + 10),
    )
    return () => clearTimeout(timer)
  }, [items])
  return (
    <div className={'meteors' + (compact ? ' meteors-compact' : '')} aria-hidden="true">
      {items.map((item) => {
        const pending = item.phase === '预测'
        const Icon = pending
          ? ScanLine
          : item.phase === '已撤回'
            ? X
            : ['待审批', '待补充', '执行中'].includes(item.phase)
              ? Clock3
              : ['已拦截', '失败'].includes(item.phase)
                ? TriangleAlert
                : Check
        return (
          <div key={item.key} className={'meteor lane-' + item.lane} data-phase={item.phase}>
            <div className="meteor-path">
              <i />
              <i />
              <i />
              <span className="meteor-chip">
                <Icon size={14} />
                <strong className="ellipsis">{item.label}</strong>
                <span>{tr(item.phase)}</span>
                {pending && <small>{item.score}%</small>}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
