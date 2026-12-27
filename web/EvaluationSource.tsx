import { ArrowUpRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Evaluation, Session } from '../shared'
import { readTurnHistory } from '../turnHistory'
import { useT } from './i18n'
import './evaluation-source.css'

// Quality links use the message ID alone, so a duplicate ID is unsafe even
// for newer evaluation origins that carry the session ID. Cache only the
// index for an immutable snapshot; never cache the projected customer text.
const indexes = new WeakMap<Session[], Map<string, Session | undefined>>()

function owner(sessions: Session[], row: Evaluation) {
  const origin = row.origin
  if (origin?.kind !== 'turn' || !origin.messageId) return
  let index = indexes.get(sessions)
  if (!index) {
    index = new Map()
    for (const session of sessions)
      for (const message of session.messages)
        index.set(message.id, index.has(message.id) ? undefined : session)
    indexes.set(sessions, index)
  }
  const session = index.get(origin.messageId)
  if (!session || (origin.sessionId !== undefined && origin.sessionId !== session.id)) return
  return session
}

export function evaluationSource(sessions: Session[], row: Evaluation) {
  if (row.origin?.kind !== 'turn') return
  const session = owner(sessions, row)
  if (!session) return
  const source = readTurnHistory(session, row.origin.messageId)
  if (!source) return
  if (session.agentId !== row.agentId || source.anchor.text !== row.text.trim()) return 'standalone'
  if (source.error) return
  return { sessionId: session.id, channel: session.channel, direction: session.phone?.direction, ...source }
}

export function EvaluationSource({
  sessions,
  row,
  baseline,
  contextCount,
}: {
  sessions: Session[]
  row: Evaluation
  baseline?: Session[]
  contextCount?: number
}) {
  const tr = useT()
  const [expanded, show] = useState(false)
  const { origin } = row
  const current = useMemo(() => evaluationSource(sessions, row), [sessions, row])
  const snapshotChanged = useMemo(
    () =>
      baseline &&
      owner(sessions, row) !== owner(baseline, row) &&
      JSON.stringify(evaluationSource(baseline, row)) !== JSON.stringify(current),
    [baseline, sessions, row, current],
  )
  if (origin?.kind !== 'turn') return null
  const changed =
    snapshotChanged ||
    (contextCount !== undefined &&
      !!current &&
      (current === 'standalone' || current.prefix.length !== contextCount))
  if (changed || !current || current === 'standalone')
    return (
      <small className="ev-origin muted">
        {tr(
          changed
            ? '来源前文已变化，请重新评估。'
            : !current
              ? '无法定位来源轮次。'
              : '输入或智能体与来源不同，不带入前文。',
        )}
      </small>
    )
  return (
    <details className="ev-origin" onToggle={(event) => show(event.currentTarget.open)}>
      <summary>
        {tr('查看当前来源')} · {tr('轮次')} {current.ordinal} · {current.sessionId}
      </summary>
      {expanded && (
        <div>
          <span>{tr('仅列出当前来源中的客户发言，不包含历史回复或执行结果。')}</span>
          <ol aria-label={tr('来源发言')} tabIndex={0}>
            {[...current.prefix, current.anchor].map((input, index) => (
              <li value={current.positions[index] ?? current.ordinal} key={index}>
                {input.attached && tr('[附件]') + (input.text ? ' ' : '')}
                {input.text}
              </li>
            ))}
          </ol>
          <a
            className="op-link"
            href={location.pathname + '#quality/' + encodeURIComponent(origin.messageId) + '?tab=metrics'}
            target="_blank"
            rel="noopener noreferrer"
          >
            {tr('在新标签页查看质检轮次')} <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        </div>
      )}
    </details>
  )
}
