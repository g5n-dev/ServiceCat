import { ArrowRight, CheckCircle2, Clock3, Headphones, MessageSquare, Pause } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Session } from '../shared'
import { useT } from './i18n'
import { format } from './ui'
import './desk-monitor.css'

// An AI handover confirmation is not an agent reply. Start the clock at
// the first customer message in the most recent uninterrupted group.
function waitingSince(s: Session) {
  let since: number | undefined
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const message = s.messages[i]
    if (message.role === 'operator' || (message.role === 'assistant' && since !== undefined)) break
    if (message.role === 'user') since = message.createdAt
  }
  return since
}

export function deskQueues(sessions: Session[]) {
  const staff: Session[] = []
  const held: Session[] = []
  const waits: { session: Session; since: number }[] = []
  for (const session of sessions) {
    if (session.sandbox) continue
    if (session.status === 'paused') held.push(session)
    if (session.status !== 'human') continue
    staff.push(session)
    const since = waitingSince(session)
    if (since !== undefined) waits.push({ session, since })
  }
  waits.sort((a, b) => a.since - b.since)
  return { staff, held, waiting: waits.map((w) => w.session), oldest: waits[0] }
}

const metrics = [
  [
    'waiting',
    '待回复',
    MessageSquare,
    '人工接待中，客户最后发言后还没有坐席回复。按最近连续留言的首条计时，已读不影响等待。',
  ],
  ['staff', '人工会话', Headphones, '筛选人工接待的会话，不含沙盒'],
  ['held', '暂停中', Pause, '筛选已暂停的会话，不含沙盒'],
] as const

function WaitTime({ since }: { since: number }) {
  const tr = useT()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [since])
  const minutes = Math.max(0, Math.floor((now - since) / 60000))
  const hours = Math.floor(minutes / 60)
  const label =
    hours >= 24
      ? tr('{d} 天 {h} 小时')
          .replace('{d}', String(Math.floor(hours / 24)))
          .replace('{h}', String(hours % 24))
      : hours
        ? tr('{h} 小时 {m} 分')
            .replace('{h}', String(hours))
            .replace('{m}', String(minutes % 60))
        : minutes
          ? tr('{n} 分钟').replace('{n}', String(minutes))
          : tr('不足 1 分钟')
  return (
    <time dateTime={new Date(since).toISOString()} title={format(since)}>
      {label}
    </time>
  )
}

export function DeskMonitor({
  queues,
  filter,
  onPick,
}: {
  queues: ReturnType<typeof deskQueues>
  filter: string
  onPick: (queue: (typeof metrics)[number][0], sessionId?: string) => void
}) {
  const tr = useT()
  const { oldest } = queues
  return (
    <section aria-label={tr('接待概览')} className="sc-monitor">
      <div className="sc-monitor-queues">
        {metrics.map(([key, label, Icon, help]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            aria-description={tr(help)}
            title={tr(help)}
            onClick={() => onPick(key)}
          >
            <strong>
              <Icon size={14} aria-hidden />
              {queues[key].length}
            </strong>
            <span>{tr(label)}</span>
          </button>
        ))}
      </div>
      {oldest ? (
        <button
          className="sc-monitor-oldest"
          type="button"
          onClick={() => onPick('waiting', oldest.session.id)}
        >
          <Clock3 size={13} aria-hidden />
          {tr('最久待回复')}
          <span className="ellipsis">{oldest.session.name}</span>
          <WaitTime since={oldest.since} />
          <ArrowRight size={14} aria-hidden />
        </button>
      ) : (
        <div className="sc-monitor-clear">
          <CheckCircle2 size={14} aria-hidden />
          {tr('暂无待回复会话')}
        </div>
      )}
    </section>
  )
}
