import { ArrowUpRight, PhoneIncoming, PhoneOutgoing, SlidersHorizontal } from 'lucide-react'
import type { Session, State } from '../shared'
import {
  interruptionAllowed,
  interruptionFor,
  phoneStage,
  phoneStageLabels,
  type PhoneStage,
} from '../speech'
import { useT } from './i18n'
import { phoneSummary } from './phoneView'
import './phone-bar.css'

export type Dial = { direction: 'inbound' | 'outbound'; contactId: string; purpose: string }

export function PhoneBar({
  dial,
  set,
  state,
  call,
  agent,
  locked,
  inspect,
}: {
  dial: Dial
  set: (v: Dial) => void
  state: State
  call?: Session
  agent: string
  locked: boolean
  inspect: (stage: PhoneStage) => void
}) {
  const tr = useT()
  const phone = call?.phone
  const direction = phone?.direction ?? dial.direction
  const context = phone ?? { direction, phase: direction === 'outbound' ? 'ringing' : 'connected' }
  const stage = phoneStage(context)!
  const profile = interruptionFor(state.interruption, context)
  const ModeIcon = direction === 'outbound' ? PhoneOutgoing : PhoneIncoming
  const mode = interruptionAllowed(state.policy, agent) ? profile.mode : 'off'
  return (
    <div className="phone-bar">
      <div className="phone-settings">
        {call ? (
          <strong className="phone-phase">
            <ModeIcon size={15} />
            {phoneSummary(call, tr)}
          </strong>
        ) : (
          <div role="group" aria-label={tr('通话方向')} className="phone-choice">
            {(['inbound', 'outbound'] as const).map((value) => {
              const Icon = value === 'outbound' ? PhoneOutgoing : PhoneIncoming
              return (
                <button
                  key={value}
                  disabled={locked}
                  aria-pressed={direction === value}
                  onClick={() => set({ ...dial, direction: value })}
                >
                  <Icon size={14} />
                  {tr(value === 'outbound' ? '呼出' : '呼入')}
                </button>
              )
            })}
          </div>
        )}
        <button className="phone-policy" disabled={!call && locked} onClick={() => inspect(stage)}>
          <SlidersHorizontal size={13} />
          {tr(phoneStageLabels[stage])} ·{' '}
          {tr({ semantic: '联合打断', off: '关闭打断', immediate: '声学即时打断' }[mode])}
          {profile.adaptive && mode !== 'off' && <span>{tr('自适应')}</span>}
          <ArrowUpRight size={13} />
        </button>
      </div>
      {direction === 'outbound' &&
        (call ? (
          <div className="phone-about">
            {phone?.contactId} · {phone?.purpose}
          </div>
        ) : (
          <div className="phone-fields">
            <label>
              {tr('模拟联系人 ID')}
              <input
                value={dial.contactId}
                spellCheck={false}
                disabled={locked}
                maxLength={40}
                onChange={(e) => set({ ...dial, contactId: e.target.value })}
              />
            </label>
            <label>
              {tr('呼出目的')}
              <input
                value={dial.purpose}
                disabled={locked}
                maxLength={80}
                onChange={(e) => set({ ...dial, purpose: e.target.value })}
              />
            </label>
          </div>
        ))}
    </div>
  )
}
