import { AudioLines, ChevronRight, GitMerge, Workflow, Mic } from 'lucide-react'
import { useState } from 'react'
import type { PublicVoice, VoiceEstimate, VoiceMethod } from '../workspaceContracts'
import { useT } from './i18n'
import { Modal } from './ui'

const methods = [
  { id: 'cascade', name: '三段式级联', Icon: Workflow },
  { id: 'hybrid', name: '混合语音', Icon: GitMerge },
  { id: 'native', name: '端到端实时语音', Icon: AudioLines },
] as const

type Props = {
  voice: PublicVoice
  method: VoiceMethod
  human: boolean
  locked: boolean
  listening: boolean
  early: boolean
  onChange: (method: VoiceMethod) => void
  onEarly: (value: boolean) => void
  onStart?: () => void
}

export function GuestVoiceModes({
  voice,
  method,
  human,
  locked,
  listening,
  early,
  onChange,
  onEarly,
  onStart,
}: Props) {
  const tr = useT('support')
  const [open, setOpen] = useState(false)
  if (!voice.realtime) return null
  const selected = methods.find((m) => m.id === method)!
  const hint = human
    ? '人工接待时仅支持三段式级联'
    : method === 'hybrid'
      ? '实时模型转写，工作区处理并用统一音色朗读。'
      : method === 'native'
        ? voice.tts
          ? '日常交流用模型原声，业务答复由工作区朗读。'
          : '日常交流用模型原声，业务答复仅显示文字。'
        : '先识别语音，再由工作区处理并朗读。'
  const choices = (
    <div className="guest-voice-choice" data-listening={listening || undefined}>
      <div role="group" aria-label={tr('语音模式')} aria-describedby="guest-voice-hint">
        {methods.map(({ id, name, Icon }) => {
          const reason =
            id !== 'cascade' && human
              ? '人工接待时仅支持三段式级联'
              : id === 'hybrid' && !voice.tts
                ? '混合语音需要启用工作区语音合成'
                : ''
          return (
            <button
              type="button"
              key={id}
              aria-pressed={method === id}
              aria-description={reason ? tr(reason) : undefined}
              title={reason ? tr(reason) : undefined}
              disabled={locked || !!reason}
              onClick={() => onChange(id)}
            >
              <Icon size={15} aria-hidden />
              {tr(name)}
            </button>
          )
        })}
      </div>
      <small id="guest-voice-hint" role="status">
        {tr(hint)}
      </small>
      {!human && method !== 'cascade' && voice.earlyVoice && (
        <label>
          <span>
            <input
              type="checkbox"
              disabled={locked || listening}
              aria-label={tr('提前识别意图')}
              aria-describedby="guest-early-hint"
              checked={early}
              onChange={(event) => onEarly(event.target.checked)}
            />
            {tr('提前识别意图')}
          </span>
          <small id="guest-early-hint">
            {tr('说话时分段发送音频给实时模型。若已配置意图模型，还会发送脱敏文本。')}
          </small>
        </label>
      )}
    </div>
  )
  return (
    <>
      <button
        type="button"
        className="guest-voice-summary"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <selected.Icon size={15} aria-hidden />
        {tr('语音模式')} · {tr(selected.name)}
        {early && <strong>{tr('提前识别意图')}</strong>}
        <ChevronRight size={15} aria-hidden />
      </button>
      {open ? (
        <Modal title={tr('语音模式')} onClose={() => setOpen(false)} width={560}>
          {choices}
          {onStart && (
            <button
              type="button"
              className="btn primary guest-call-action"
              disabled={locked || listening}
              onClick={() => {
                if (document.hidden) return
                setOpen(false)
                onStart()
              }}
            >
              <Mic size={16} aria-hidden /> {tr('打开麦克风并通话')}
            </button>
          )}
        </Modal>
      ) : (
        choices
      )}
    </>
  )
}

const sources = { rules: '规则匹配', model: '模型识别', both: '规则和模型' }
export function VoiceHint({ value, interim }: { value: VoiceEstimate; interim: boolean }) {
  const tr = useT('support')
  return (
    <small className="guest-voice-estimate" role="status">
      <span>
        {tr(interim ? '意图预判' : '意图识别')} · {tr(sources[value.source])}
      </span>
      <strong key={value.labels.join() + value.source}>{value.labels.map(tr).join(' / ')}</strong>
      {!!value.missing?.length && (
        <span key={value.missing.join()}>
          {tr('待补充')} {value.missing.map(tr).join(' / ')}
        </span>
      )}
    </small>
  )
}
