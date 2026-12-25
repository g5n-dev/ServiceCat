import type { DashboardTurnScope } from './dashboard.ts'
import type { State } from './shared.ts'
import { buildTurns, type Turn } from './turns.ts'
import { turnSignals } from './turnSignals.ts'

export type DashboardTurnCard = { value: string; note: string; scope: DashboardTurnScope }

export function dashboardTurnMetrics(
  state: Pick<State, 'sessions' | 'tasks' | 'events'>,
  since: number,
  now: number,
  show: { voice: boolean; reuse: boolean },
): { tvoice: DashboardTurnCard; reuse: DashboardTurnCard } {
  // No turn graph on the default dashboard. The caller already applied the
  // session filters. Use the input timestamp, not a later response or replay.
  const turns =
    show.voice || show.reuse
      ? buildTurns(show.voice ? state : { sessions: state.sessions, tasks: [], events: [] }).filter(
          ({ input }) => !input.inherited && input.createdAt >= since && input.createdAt <= now,
        )
      : []
  const voice = turnSignals(show.voice ? turns : [], 'voice').find((s) => s.label === '首帧 P95')!
  const execution = turnSignals(show.reuse ? turns : [], 'execution')
  const reuse = execution.find((s) => s.label === '预取复用率')!
  const prepared = execution.find((s) => s.label === '本地预取')!
  const ids = (rows: Turn[]) => rows.map((t) => t.input.id)
  return {
    tvoice: {
      value: voice.value,
      note: 'n = ' + voice.rows.length,
      scope: { panel: 'voice', metric: '首帧 P95', ids: ids(voice.rows) },
    },
    reuse: {
      value: reuse.value,
      note: reuse.range,
      // Pass the denominator so that the drill-down recalculates the same rate.
      scope: { panel: 'execution', metric: '预取复用率', ids: ids(prepared.rows) },
    },
  }
}
