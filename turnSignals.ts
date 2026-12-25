import { problemTurn, turnStatus, type Turn } from './turns.ts'
import { controlCodes, controlLabels, orchestrationGroups } from './turnOrchestration.ts'

const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const dispatch = (t: Turn) => t.input.caseInfo?.dispatch

// Only the gateway's measured first write is a Tvoice sample. Never estimate
// this by adding stage durations (they can overlap or contain multiple clips).
export function downlink(t: Turn) {
  const n = t.input.caseInfo?.simDownlinkMs ?? t.events.find((e) => e.type === 'sim.downlink')?.data.latencyMs
  return valid(n) ? n : undefined
}
export function eventDuration(t: Turn, type: string, field = 'latencyMs') {
  const n = t.events.find((e) => e.type === type)?.data[field]
  return valid(n) ? n : undefined
}
export const interrupted = (t: Turn) =>
  !!t.input.caseInfo?.interrupted ||
  t.events.some(
    (e) => e.type === 'sim.interrupted' || (e.type === 'runtime.interrupted' && e.data.generation),
  )
export const settled = (t: Turn) =>
  !t.input.streaming && t.session.pendingReply?.turnId !== t.input.id && !t.responses.some((r) => r.streaming)
export const needsReview = (t: Turn) => !t.review && !t.issue && settled(t)
export const needsAttention = (t: Turn) => problemTurn(t) || interrupted(t)

function count(label: string, rows: Turn[]) {
  return { label, rows, value: String(rows.length), range: '' }
}
function rate(label: string, base: Turn[], test: (t: Turn) => boolean) {
  const rows = base.filter(test)
  return {
    label,
    rows,
    value: base.length ? ((100 * rows.length) / base.length).toFixed(1) + '%' : '—',
    range: rows.length + ' / ' + base.length,
  }
}
function timings(
  label: string,
  turns: Turn[],
  measure: (t: Turn) => number | undefined,
  withMedian = false,
): Signal[] {
  const entries = turns
    .flatMap((t) => {
      const n = measure(t)
      return valid(n) ? [{ t, n }] : []
    })
    .sort((a, b) => b.n - a.n)
  const rows = entries.map(({ t }) => t)
  return (withMedian ? [50, 95] : [95]).map((percentile) => {
    const n = entries[entries.length - Math.ceil((entries.length * percentile) / 100)]?.n
    return {
      label: label + ' P' + percentile,
      measure,
      rows,
      value: n === undefined ? '—' : n + ' ms',
      range: rows.length + ' / ' + turns.length,
    }
  })
}
export const signalPanels = {
  orchestration: [
    '话轮编排',
    '每轮按一项主要结果计数，附和不算无响应。让出话轮以回复提交或人工交接为准，终端播放另看回执。',
  ],
  overview: ['轮次质量', '回复耗时从消息接收到生成结束，排除识别、合成和异步审批。有效样本'],
  voice: [
    'Tvoice',
    '终端通话从话段结束到服务端发出首帧，不含终端播放。识别和合成按各渠道每轮首个完成事件统计。',
  ],
  execution: ['预取与执行', '按轮统计。预取复用率以有本地预取的轮次为分母，外部参数预绑定不计入。'],
}
export type Panel = keyof typeof signalPanels
type Signal = {
  label: string
  value: string
  rows: Turn[]
  range: string
  measure?: (t: Turn) => number | undefined
}
export function turnSignals(turns: Turn[], panel: Panel): Signal[] {
  if (panel === 'orchestration')
    return Array.from(orchestrationGroups(turns), ([kind, rows]) => ({
      ...count(controlLabels[kind], rows),
      range: controlCodes[kind],
    }))
  if (panel === 'voice')
    return [
      ...timings('首帧', turns, downlink, true),
      ...timings('识别排队', turns, (t) => eventDuration(t, 'asr.completed', 'queueMs')),
      ...timings('识别', turns, (t) => eventDuration(t, 'asr.completed')),
      ...timings('合成', turns, (t) => eventDuration(t, 'tts.completed')),
      count(
        '播放被打断',
        turns.filter((t) => t.events.some((e) => e.type === 'sim.interrupted')),
      ),
    ]
  if (panel === 'execution') {
    const planned = turns.filter(dispatch)
    const prepared = planned.filter((t) => dispatch(t)!.prepared > 0)
    return [
      ...timings('规划', turns, (t) => dispatch(t)?.planMs),
      rate('直接调度率', planned, (t) => dispatch(t)!.direct > 0),
      count('本地预取', prepared),
      rate('预取复用率', prepared, (t) => dispatch(t)!.reused > 0),
      count(
        '语音预取复用',
        planned.filter((t) => dispatch(t)!.partial > 0),
      ),
      count(
        '外部参数预绑定',
        planned.filter((t) => dispatch(t)!.bound > 0),
      ),
    ]
  }
  return [
    count('用户轮次', turns),
    ...timings('回复耗时', turns, (t) => t.latency, true),
    rate('复核覆盖率', turns.filter(settled), (t) => !!t.review || !!t.issue),
    count(
      '问题待复核',
      turns.filter((t) => needsReview(t) && needsAttention(t)),
    ),
    count(
      '任务异常',
      turns.filter((t) => t.jobs.some((j) => ['uncertain', 'failed'].includes(j.status))),
    ),
  ]
}
export function diagnosticFilters(turns: Turn[]): Signal[] {
  return [
    count(
      '策略拦截',
      turns.filter((t) => t.intents.some((i) => i.status === 'blocked')),
    ),
    count(
      '模型降级',
      turns.filter((t) => t.input.caseInfo?.model?.failed || t.events.some((e) => e.type === 'model.failed')),
    ),
    count(
      '生成被打断',
      turns.filter(
        (t) =>
          t.input.caseInfo?.interrupted ||
          t.events.some((e) => e.type === 'runtime.interrupted' && e.data.generation),
      ),
    ),
    count(
      '待补充',
      turns.filter((t) => turnStatus(t) === '待补充'),
    ),
  ]
}
