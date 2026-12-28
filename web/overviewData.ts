import type { DashboardLayout } from '../dashboard'
import type { Channel, Session, Task } from '../shared'
import { waitingSince } from './waitingSince.ts'

export type Range = DashboardLayout['range']
export const durations = { hour: '近 1 小时', day: '近 24 小时', week: '近 7 天', month: '近 30 天' }
export const ranges = { hour: 3600000, day: 86400000, week: 7 * 86400000, month: 30 * 86400000 }
const partitions = { hour: 12, day: 12, week: 7, month: 15 }

export type Series = 'created' | 'messages'
export type Focus = { channel?: Channel; slot?: number; series?: Series }
export type Bin = { start: number; end: number; created: number; messages: number }

// Each visible row is a conversation, even when it received several messages
// in the same bin. Keep the channel mix global so one click can change channel.
export function activity(sessions: Session[], cutoff: number, range: Range, focus: Focus = {}) {
  const size = partitions[range]
  const width = ranges[range] / size
  const end = cutoff + ranges[range]
  const bins: Bin[] = Array.from({ length: size }, (_, i) => ({
    start: cutoff + i * width,
    end: cutoff + (i + 1) * width,
    created: 0,
    messages: 0,
  }))
  const channels = new Map<Channel, number>()
  const visible: Session[] = []
  const totals = { created: 0, messages: 0 }
  const { channel, slot, series } = focus
  // [start, end) except for the very last endpoint, which belongs to this period.
  const bucket = (at: number) => (at === end ? size - 1 : Math.floor((at - cutoff) / width))
  for (const session of sessions) {
    channels.set(session.channel, (channels.get(session.channel) ?? 0) + 1)
    if (channel && session.channel !== channel) continue
    const index = bucket(session.createdAt)
    if (bins[index]) {
      bins[index].created++
      totals.created++
    }
    let include = slot === undefined || (series !== 'messages' && slot === index)
    for (const message of session.messages) {
      // Forked context was counted at the source, before this session existed.
      if (message.role !== 'user' || message.inherited) continue
      const at = bucket(message.createdAt)
      if (!bins[at]) continue
      bins[at].messages++
      totals.messages++
      if (series !== 'created' && slot === at) include = true
    }
    if (include) visible.push(session)
  }
  return { bins, visible, totals, channels: [...channels].sort((a, b) => b[1] - a[1]) }
}

export function chartScale(peak: number) {
  if (peak <= 4) return { ceiling: Math.max(2, peak), step: 1 }
  const power = 10 ** Math.floor(Math.log10(peak / 4))
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => Number.isInteger(n) && n * 4 >= peak)!
  return { ceiling: Math.ceil(peak / step) * step, step }
}

// Exports contain aggregate counts only. UTC times are unambiguous even
// across a local daylight-saving transition.
export function trendCsv(bins: Bin[]) {
  return (
    [
      'start_utc,end_utc,new_conversations,customer_messages',
      ...bins.map((bin) =>
        [new Date(bin.start).toISOString(), new Date(bin.end).toISOString(), bin.created, bin.messages].join(
          ',',
        ),
      ),
    ].join('\r\n') + '\r\n'
  )
}

export function workQueues(sessions: Session[], tasks: Task[], cutoff: number) {
  const byId = new Map<string, Session>()
  const waiting: { session: Session; since: number }[] = []
  const approval: Task[] = []
  const issues: Task[] = []
  let completed = 0,
    total = 0,
    handed = 0
  for (const session of sessions) {
    byId.set(session.id, session)
    if (session.status !== 'human') continue
    handed++
    const since = waitingSince(session)
    if (since !== undefined) waiting.push({ session, since })
  }
  for (const task of tasks) {
    if (!byId.has(task.sessionId) || task.updatedAt < cutoff) continue
    total++
    if (task.status === 'completed') completed++
    else if (task.status === 'waiting_approval') approval.push(task)
    else if (task.status === 'failed' || task.status === 'uncertain') issues.push(task)
  }
  waiting.sort((a, b) => a.since - b.since)
  approval.sort((a, b) => a.createdAt - b.createdAt)
  issues.sort((a, b) => b.updatedAt - a.updatedAt)
  return { byId, waiting, approval, issues, completed, total, handed }
}
