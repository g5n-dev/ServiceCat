import type { VoicePairTrace } from '../voiceOrchestration'
import { useT } from './i18n'
import type { VoiceNode } from './VoiceGraph'

export type TimingRow = { node: VoiceNode; label: string; ms?: number; at?: number }
export function pairTimings(pair: VoicePairTrace): TimingRow[] {
  return [
    { node: 'reflex', label: '反射层判断', ms: pair.reflexMs },
    { node: 'planner', label: '正式回答可用', ms: pair.plannerReadyMs },
    { node: 'planner', label: '规划层结束', ms: pair.plannerMs },
    { node: 'merge', label: '汇合决策', ms: pair.mergeMs },
  ]
}

export function VoiceTimings({ rows }: { rows: TimingRow[] }) {
  const tr = useT()
  const items = rows.filter(
    (r): r is TimingRow & { ms: number } => typeof r.ms === 'number' && Number.isFinite(r.ms) && r.ms >= 0,
  )
  if (!items.length) return null
  const max = Math.max(1, ...items.map((r) => r.ms + (r.at ?? 0)))
  return (
    <div className="vs-timing">
      {items.map(({ node, ms, at = 0, label }) => (
        <div key={label} data-lane={node}>
          <span>{tr(label)}</span>
          <span className="vs-track">
            <i style={{ marginLeft: (100 * at) / max + '%', width: (100 * ms) / max + '%' }} />
          </span>
          <time>{ms} ms</time>
        </div>
      ))}
    </div>
  )
}
