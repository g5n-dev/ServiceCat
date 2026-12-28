export const metricIds = [
  'active',
  'coverage',
  'completion',
  'tasks',
  'waiting',
  'handoff',
  'missed',
  'failures',
  'latency',
  'success',
  'tvoice',
  'reuse',
  'tokens',
  'budget',
  'releases',
] as const
export type MetricId = (typeof metricIds)[number]
export type DashboardTurnScope = { ids: string[] } & (
  { panel: 'voice'; metric: '首帧 P95' } | { panel: 'execution'; metric: '预取复用率' }
)
export const periods = ['hour', 'day', 'week', 'month'] as const
export type DashboardLayout = { metrics: MetricId[]; range: (typeof periods)[number] }
export type DashboardSettings = DashboardLayout & { version: number }
const ops = metricIds.filter((key) => !['tokens', 'budget', 'releases'].includes(key))
export function dashboardFields(role: string): readonly MetricId[] {
  return role === 'admin' ? metricIds : role === 'operator' ? ops : []
}
export function dashboardDefaults(role: string): DashboardLayout {
  return {
    range: 'hour',
    metrics:
      role === 'admin'
        ? ['active', 'coverage', 'completion', 'tasks', 'waiting', 'budget']
        : role === 'operator'
          ? ['active', 'coverage', 'completion', 'tasks', 'missed', 'handoff']
          : [],
  }
}
export function dashboardDraft(
  base: DashboardLayout,
  changes: { key: string; value: string }[],
  role: string,
): DashboardLayout | undefined {
  const allowed = dashboardFields(role)
  let range = base.range
  const only = changes.some((c) => c.key === 'mode' && c.value === 'only')
  const metrics: MetricId[] = []
  const updated = new Set<string>()
  for (const { key, value } of changes) {
    if (updated.has(key)) return
    updated.add(key)
    if (key === 'mode' && ['edit', 'only'].includes(value)) continue
    if (key === 'range' && periods.some((p) => p === value)) {
      range = value as DashboardLayout['range']
      continue
    }
    const metric = allowed.find((item) => item === key)
    if (!metric || !['true', 'false'].includes(value) || (only && value === 'false')) return
    if (value === 'true') metrics.push(metric)
  }
  if (!only) for (const key of base.metrics) if (!updated.has(key) && allowed.includes(key)) metrics.push(key)
  return { metrics, range }
}
