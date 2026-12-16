import type { DashboardLayout, MetricId } from '../dashboard'
import type { Session } from '../shared'
import type { Source } from './adminData'
import { useT } from './i18n'
import { currentDraft, seedVisitState } from './navigation'
import './dashboard-filter.css'

export const durations = { hour: '近 1 小时', day: '近 24 小时', week: '近 7 天', month: '近 30 天' }
export const ranges = { hour: 3600000, day: 86400000, week: 7 * 86400000, month: 30 * 86400000 }
export const sources = { all: '全部数据', production: '排除示例与沙盒', demo: '仅示例', sandbox: '仅沙盒' }
export type ReportFilter = { source: Source; agent: string; range: DashboardLayout['range'] }
export type Drilldown = ReportFilter & {
  metric: MetricId | 'recent' | 'sessionCalls'
  label: string
  interval?: { from: number; to: number; name: string }
}

export function matchesSession(s: Session, { source, agent }: Pick<ReportFilter, 'source' | 'agent'>) {
  return (
    (!agent || s.agentId === agent) &&
    (source === 'all' ||
      (source === 'sandbox'
        ? !!s.simulation?.sandbox
        : source === 'demo'
          ? !!s.demo
          : !s.demo && !s.simulation?.sandbox))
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
