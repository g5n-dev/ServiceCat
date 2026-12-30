import type { Message } from '../shared'
import { useT } from './i18n'
import './turn-progress.css'

export function TurnProgress({ message }: { message: Message }) {
  const tr = useT('support')
  if (!message.voiceProgress?.length) return null
  return (
    <span className="guest-turn-progress">
      {message.voiceProgress.map(({ label, stage }, i) => (
        <span key={i} data-stage={stage}>
          {tr(label)} · {tr(stage)}
        </span>
      ))}
    </span>
  )
}
