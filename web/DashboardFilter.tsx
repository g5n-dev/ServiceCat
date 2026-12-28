import type { DashboardLayout, MetricId } from '../dashboard'
import type { Channel, Session } from '../shared'
import { matchesSource, type Source } from './adminData'
import { channels } from './ui'
import { useT } from './i18n'
import { currentDraft, seedVisitState } from './navigation'
import { durations } from './overviewData'
import './dashboard-filter.css'

export { ranges } from './overviewData'
export const sources = { all: '全部数据', production: '排除示例与沙盒', demo: '仅示例', sandbox: '仅沙盒' }
export type ReportFilter = { source: Source; agent: string; range: DashboardLayout['range'] }
export type ChartFilter = ReportFilter & {
  channel?: Channel
  interval?: { from: number; to: number; name: string; series?: 'created' | 'messages' }
}
export type Drilldown = ChartFilter & {
  metric: MetricId | 'recent' | 'sessionCalls'
  label: string
}

export function matchesSession(s: Session, { source, agent, channel, interval }: ChartFilter) {
  if ((agent && s.agentId !== agent) || (channel && s.channel !== channel) || !matchesSource(s, source))
    return false
  if (!interval) return true
  const inside = (at: number) => at >= interval.from && at < interval.to
  return (
    (interval.series !== 'messages' && inside(s.createdAt)) ||
    (interval.series !== 'created' &&
      s.messages.some((m) => m.role === 'user' && !m.inherited && inside(m.createdAt)))
  )
}

// Only carry the filter, not a snapshot or a list of customer IDs. Recompute
// against the current role's data on every visit, including history traversal.
export function dashboardFilter() {
  return currentDraft<Drilldown>('dashboard.filter')
}
export function carryFilter(scope: Drilldown | undefined) {
  if (scope) seedVisitState('dashboard.filter', scope)
}
export function DashboardFilter({
  scope,
  agent,
  clear,
}: {
  scope: Drilldown
  agent?: string
  clear: () => void
}) {
  const tr = useT()
  return (
    <div className="dm-scope">
      <span>
        {[
          tr(scope.label),
          scope.interval?.name ?? tr(durations[scope.range]),
          tr(sources[scope.source]),
          scope.channel && tr(channels[scope.channel]),
          scope.agent && (agent || scope.agent),
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      <button type="button" onClick={clear}>
        {tr('清除大盘筛选')}
      </button>
    </div>
  )
}
