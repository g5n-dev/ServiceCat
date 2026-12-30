import { useEffect, useMemo, useRef, useState } from 'react'
import { AudioLines, Check, CirclePause, Clock3, Mic, TriangleAlert, X } from 'lucide-react'
import type { Session } from '../shared'
import {
  EffectSwitch,
  MeteorTrack,
  useIntentEffect,
  useMeteorExpiry,
  useReducedMotion,
  type MeteorSignal,
} from './IntentMeteors'
import { usePreferences } from './Preferences'
import { useT } from './i18n'
import type { PlaybackEvent } from './voicePlayback'

type Props = {
  session?: Session
  activity?: PlaybackEvent
  recognizing: boolean
  preview?: string
}

export const phases = {
  synthesizing: ['正在合成', Clock3],
  playing: ['正在播放', AudioLines],
  paused: ['播放暂停', CirclePause],
  failed: ['播放失败', TriangleAlert],
  interrupted: ['播放已打断', X],
  ended: ['播放完成', Check],
} as const

// Seed with the visible snapshot on mount. Toggling effects, changing style or
// opening a previous call must never play its history back as new activity.
function LiveSignals({
  session,
  activity,
  recognizing,
  preview,
  particles,
  reduced,
}: Props & {
  particles: boolean
  reduced: boolean
}) {
  const tr = useT('support')
  const [items, show] = useState<MeteorSignal[]>([])
  const serial = useRef(0)
  const snapshot = useMemo(() => {
    const entries = new Map<string, Pick<MeteorSignal, 'label' | 'phase' | 'icon'>>()
    for (const m of session?.messages.slice(-12) ?? []) {
      if (m.role !== 'user') continue
      m.voiceProgress?.forEach(({ label, stage }, index) => {
        entries.set(m.id + '-' + index, { label, phase: stage })
      })
      if (m.interrupted) entries.set(m.id + '-cut', { label: '回复已打断', phase: '', icon: X })
    }
    if (preview) entries.set('preview', { label: preview, phase: '预测' })
    if (activity) {
      const [label, icon] = phases[activity.phase]
      entries.set('audio-' + activity.messageId, {
        label: activity.part === 'lead' ? '接话短句' : label,
        phase: activity.part === 'lead' ? label : '',
        icon,
      })
    }
    if (recognizing) entries.set('mic', { label: '正在转写', phase: '', icon: Mic })
    return entries
  }, [session?.messages, activity, recognizing, preview])
  const seen = useRef(snapshot)
  useEffect(() => {
    const previous = seen.current
    seen.current = snapshot
    const now = Date.now()
    const updates: MeteorSignal[] = []
    for (const [id, value] of snapshot) {
      const prior = previous.get(id)
      if (prior?.label === value.label && prior.phase === value.phase) continue
      const lane = id.startsWith('audio-') || id === 'mic' ? 1 : updates.length % 2 ? 2 : 0
      updates.push({ ...value, id, key: String(++serial.current), lane, emergedAt: now, expires: now + 3350 })
    }
    if (!updates.length && previous.size === snapshot.size) return
    show((before) => {
      let visible = before.filter((item) => item.expires > now && snapshot.has(item.id))
      for (const item of updates)
        visible = [...visible.filter((other) => other.id !== item.id && other.lane !== item.lane), item]
      return visible
    })
  }, [snapshot])
  useMeteorExpiry(items, show)
  return (
    <MeteorTrack
      compact={false}
      items={items.map((item) => ({ ...item, label: tr(item.label) }))}
      particles={particles}
      reduced={reduced}
    />
  )
}

export function CallSignals({ userId, ...props }: Props & { userId: string }) {
  const tr = useT()
  const effects = useIntentEffect(userId)
  const { soundStyle } = usePreferences()
  const reduced = useReducedMotion()
  return (
    <div className="call-signals">
      <EffectSwitch
        {...effects}
        description={tr(reduced ? '用静态标签显示意图和播放状态' : '显示意图和播放状态')}
      />
      {effects.enabled && (
        <LiveSignals key={soundStyle} {...props} particles={soundStyle === 'particles'} reduced={reduced} />
      )}
    </div>
  )
}
