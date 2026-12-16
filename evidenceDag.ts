import type { MetricResult } from './evidence.ts'

// Stage dependencies for evaluation, not inferred runtime traces. Ranks are
// strictly increasing along every edge, including the interruption path.
export const stages = [
  ['声学', 0, 0],
  ['语音活动', 1, 0],
  ['语音识别', 2, 0],
  ['IVR', 2, -1],
  ['意图识别', 3, 0],
  ['打断', 3, 1],
  ['执行', 4, -1],
  ['生成', 4, 0],
  ['回复质检', 5, -1],
  ['合成与播放', 5, 0],
  ['端到端', 6, 0],
] as const
export type Stage = (typeof stages)[number][0]
export const dependencies: readonly [Stage, Stage][] = [
  ['声学', '语音活动'],
  ['语音活动', '语音识别'],
  ['语音识别', '意图识别'],
  ['IVR', '意图识别'],
  ['意图识别', '执行'],
  ['执行', '生成'],
  ['意图识别', '生成'],
  ['生成', '合成与播放'],
  ['语音活动', '打断'],
  ['打断', '合成与播放'],
  ['生成', '回复质检'],
  ['回复质检', '端到端'],
  ['合成与播放', '端到端'],
]
export function focusPath(target: string) {
  const upstream = new Set([target]),
    downstream = new Set([target])
  for (const [from, to] of dependencies) if (downstream.has(from)) downstream.add(to)
  for (const [from, to] of [...dependencies].reverse()) if (upstream.has(to)) upstream.add(from)
  return (from: string, to = from) =>
    !target || (upstream.has(from) && upstream.has(to)) || (downstream.has(from) && downstream.has(to))
}
export function coverage(metrics: MetricResult[]) {
  const buckets = new Map<string, { count: number; available: number; paired: number }>()
  for (const m of metrics) {
    const b = buckets.get(m.layer) ?? { count: 0, available: 0, paired: 0 }
    b.count++
    if (m.a.n || m.b.n) b.available++
    if (m.pairedA.n) b.paired++
    buckets.set(m.layer, b)
  }
  return buckets
}
