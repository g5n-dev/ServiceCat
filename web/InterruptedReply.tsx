import type { Message } from '../shared'
import { useT } from './i18n'

export function InterruptedReply({ message }: { message: Message }) {
  const tr = useT()
  if (message.caseInfo?.playbackPause || message.playbackPause)
    return <span className="tag">{tr('已暂停播报')}</span>
  if (!message.interrupted && !message.caseInfo?.interrupted) return null
  return (
    <span className="tag orange">
      {tr(message.role === 'assistant' ? '已打断 · 回复片段' : '回复已打断')}
    </span>
  )
}
