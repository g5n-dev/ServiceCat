import { memo, useEffect, useId, useMemo, useState, type PointerEvent } from 'react'
import { ArrowUpRight, ChartSpline, ChevronDown, Radio, RotateCcw } from 'lucide-react'
import {
  phases,
  turnsInSample,
  type PerformanceReport,
  type PerformanceSample,
  type Phase,
} from '../performanceSamples'
import { api, Modal, stamp, type PageProps } from './ui'
import { useVisitState } from './navigation'
import { useT } from './i18n'
import { useLiveSignal } from './useLiveMotion'
import './performance-panel.css'

type Props = Pick<PageProps, 'go' | 'state'>
type Sample = PerformanceSample
type Traffic = Exclude<keyof Sample, 'time' | 'elapsedMs' | 'values' | 'process'>
type Process = keyof NonNullable<Sample['process']>
type Metric = Phase | Traffic | Process
const stage: Record<Phase, string> = {
  tvoice: 'Tvoice 首帧',
  asrQueue: '识别排队',
  asr: '语音识别',
  planning: '意图规划',
  tool: '工具执行',
  modelFirst: '模型首字',
  model: '模型调用',
  reply: '回复生成',
  tts: '语音合成',
  windowWait: '下行窗口等待',
  localStop: '终端停播',
  http: 'HTTP 请求',
  storage: '存储写入',
}
const traffic: Record<Traffic, string> = {
  calls: '当前通话',
  flowCalls: '流控通话',
  pendingBytes: '下行在途',
  peakBytes: '单段积压峰值',
  rxBytes: '周期上行',
  txBytes: '周期下行',
  droppedFrames: '丢弃帧',
  interruptions: '打断次数',
  failures: '失败次数',
}
const processLabels: Record<Process, string> = {
  cpuPct: 'CPU（单核 100%）',
  heapBytes: '堆内存',
  rssBytes: '常驻内存',
  loopMs: '采样超时偏差',
}
const isPhase = (key: Metric): key is Phase => Object.hasOwn(stage, key)
const isTraffic = (key: Metric): key is Traffic => Object.hasOwn(traffic, key)
const label = (key: Metric) =>
  isPhase(key) ? stage[key] : isTraffic(key) ? traffic[key] : processLabels[key]
const measure = (s: Sample, key: Metric) =>
  isPhase(key) ? s.values[key]?.p95 : isTraffic(key) ? s[key] : s.process?.[key]
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format
function formatValue(key: Metric, n: number | undefined) {
  if (n == null) return '—'
  if (key.endsWith('Bytes')) {
    const size = n >= 1048576 ? 2 : n >= 1024 ? 1 : 0
    return number(n / 1024 ** size) + ' ' + ['B', 'KiB', 'MiB'][size]
  }
  if (key === 'cpuPct') return number(n) + '%'
  return number(n) + (isPhase(key) || key === 'loopMs' ? ' ms' : '')
}

// Poll only while visible and keep at most one request in flight.
function useSamples() {
  const [report, set] = useState<PerformanceReport>()
  const [failed, warn] = useState(false)
  const [retry, request] = useState(0)
  useEffect(() => {
    let pending: AbortController | undefined, timer: number
    async function refresh() {
      clearTimeout(timer)
      pending?.abort()
      if (document.hidden) return
      const controller = (pending = new AbortController())
      let interval = 5000
      try {
        const data = await api<PerformanceReport>(
          '/performance',
          undefined,
          'GET',
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        )
        if (controller.signal.aborted) return
        set(data)
        warn(false)
        interval = Math.max(1000, data.intervalMs)
      } catch {
        if (controller.signal.aborted) return
        warn(true)
        set(undefined)
      }
      timer = window.setTimeout(refresh, interval)
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      pending?.abort()
      clearTimeout(timer)
    }
  }, [retry])
  return { report, failed, reload: () => request((n) => n + 1) }
}

type Cursor = { key?: Metric; minutes: number; time?: number }
const Chart = memo(function Chart({
  samples,
  interval,
  cursor,
  change,
  open,
}: {
  samples: Sample[]
  interval: number
  cursor: Cursor
  change: (v: Cursor) => void
  open: (s: Sample) => void
}) {
  const tr = useT(),
    gradient = useId()
  const [hover, read] = useState<number>()
  const { key: metric, minutes } = cursor
  // A pointer move changes only the cursor. Rebuild paths only when the
  // sample window, interval or metric changes.
  const { latest, rows, key, points, hasData, scale, pos, bands } = useMemo(() => {
    const latest = samples.at(-1)!
    const rows = minutes ? samples.filter((s) => s.time > latest.time - minutes * 60000) : samples
    const key =
      metric ??
      (['tvoice', 'reply', 'model', ...phases] as Phase[]).find((k) => samples.some((s) => s.values[k])) ??
      'calls'
    const points = rows.map((s) => measure(s, key))
    const valid = points.filter((v) => v != null)
    const scale = Math.max(1, ...valid)
    const pos = (i: number) =>
      rows.length === 1
        ? 50
        : latest.time === rows[0].time
          ? (100 * i) / (rows.length - 1)
          : (100 * (rows[i].time - rows[0].time)) / (latest.time - rows[0].time)
    const bands: { start: number; end: number; path: string }[] = []
    let previous: number | undefined
    for (let i = 0; i < rows.length; i++) {
      const n = points[i]
      if (n === undefined) continue
      const xy = pos(i) * 10 + ',' + (88 - (84 * n) / scale)
      if (previous === i - 1 && rows[i].time - rows[previous].time <= interval * 1.75) {
        const band = bands[bands.length - 1]
        band.end = pos(i) * 10
        band.path += ' L' + xy
      } else bands.push({ start: pos(i) * 10, end: pos(i) * 10, path: 'M' + xy + ' h0.01' })
      previous = i
    }
    return { latest, rows, key, points, hasData: valid.length > 0, scale, pos, bands }
  }, [samples, interval, minutes, metric])
  const pin = cursor.time == null ? -1 : rows.findIndex((s) => s.time === cursor.time)
  const focus = hover ?? (pin >= 0 ? pin : rows.length - 1)
  const index = Math.min(rows.length - 1, focus)
  const sample = rows[index]
  const phase = isPhase(key) ? sample.values[key] : undefined
  const value = (phase?.approximate ? '≈ ' : '') + formatValue(key, points[index])
  const time = stamp(sample.time, true)
  const reading = useLiveSignal<HTMLElement>(
    key,
    latest.time,
    hover === undefined && pin < 0 && points[index] != null,
  )
  function move(e: PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (100 * (e.clientX - rect.left)) / rect.width
    // Samples are time ordered. Snap to the nearer of the two neighbours
    // even when a missing sample leaves a long gap.
    let left = 0,
      right = rows.length - 1
    while (left < right) {
      const middle = (left + right) >>> 1
      if (pos(middle) < x) left = middle + 1
      else right = middle
    }
    return left > 0 && Math.abs(pos(left - 1) - x) <= Math.abs(pos(left) - x) ? left - 1 : left
  }
  function pick(i: number) {
    read(undefined)
    change({ ...cursor, time: rows[Math.max(0, Math.min(rows.length - 1, i))].time })
  }
  const options = Object.keys(traffic) as Traffic[]
  const process = Object.keys(processLabels) as Process[]
  const metrics: Metric[] = [...options, ...(sample.process ? process : [])]
  const aria = tr(label(key)) + (isPhase(key) ? ' P95' : '') + ' · ' + time + ' · ' + value
  return (
    <>
      <div className="pf-tools">
        <select
          aria-label={tr('性能曲线指标')}
          value={key}
          onChange={(e) => change({ ...cursor, key: e.target.value as Metric })}
        >
          <optgroup label={tr('阶段耗时')}>
            {(Object.keys(stage) as Phase[]).map((k) => (
              <option key={k} value={k}>
                {tr(stage[k])} P95
              </option>
            ))}
          </optgroup>
          <optgroup label={tr('传输与通话')}>
            {options.map((k) => (
              <option key={k} value={k}>
                {tr(traffic[k])}
              </option>
            ))}
          </optgroup>
          {latest.process && (
            <optgroup label={tr('进程资源')}>
              {process.map((k) => (
                <option key={k} value={k}>
                  {tr(processLabels[k])}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <div role="group" aria-label={tr('趋势时段')}>
          {[1, 5, 0].map((m) => (
            <button
              key={m}
              aria-pressed={cursor.minutes === m}
              onClick={() => {
                read(undefined)
                change({ key, minutes: m })
              }}
            >
              {m ? m + ' min' : tr('全部')}
            </button>
          ))}
        </div>
      </div>
      <div className="pf-body">
        <div className="pf-reading">
          <div>
            <button
              className="pf-follow"
              disabled={pin < 0}
              onClick={() => change({ ...cursor, time: undefined })}
            >
              {pin >= 0 ? <RotateCcw size={12} /> : <Radio size={13} />}
              {tr(pin >= 0 ? '回到最新' : '跟随最新')}
            </button>
            <time>{time}</time>
          </div>
          <strong ref={reading}>{value}</strong>
          {isPhase(key) ? (
            <small title={phase?.approximate ? tr('分位数为抽样估算，样本量为完整计数') : undefined}>
              n = {phase?.count ?? 0} · P50 {phase?.approximate ? '≈ ' : ''}
              {formatValue(key, phase?.p50)} · Max {formatValue(key, phase?.max)}
            </small>
          ) : (
            <small>
              {tr('采样时长')} · {number(sample.elapsedMs / 1000)} s
            </small>
          )}
        </div>
        <div className="pf-graph">
          <div
            role="slider"
            data-pinned={pin >= 0 || undefined}
            tabIndex={0}
            aria-label={tr('采样时间')}
            aria-valuemin={1}
            aria-valuemax={rows.length}
            aria-valuenow={index + 1}
            aria-valuetext={aria}
            title={tr('悬停读数，点击或用方向键锁定，Esc 跟随最新')}
            onPointerMove={(e) => {
              if (pin < 0 && e.pointerType !== 'touch') read(move(e))
            }}
            onPointerLeave={() => read(undefined)}
            onPointerDown={(e) => pick(move(e))}
            onKeyDown={(e) => {
              const offset: Record<string, number> = {
                Home: 0,
                End: rows.length - 1,
                ArrowLeft: index - 1,
                ArrowDown: index - 1,
                ArrowRight: index + 1,
                ArrowUp: index + 1,
              }
              if (e.key === 'Escape') {
                read(undefined)
                change({ ...cursor, time: undefined })
              } else if (Object.hasOwn(offset, e.key)) pick(offset[e.key])
              else return
              e.preventDefault()
            }}
          >
            <svg aria-hidden="true" viewBox="0 0 1000 92" preserveAspectRatio="none">
              <defs>
                <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                  <stop stopColor="var(--accent)" stopOpacity=".17" />
                  <stop offset="1" stopColor="var(--accent)" stopOpacity=".02" />
                </linearGradient>
              </defs>
              <path
                d="M0 4H1000 M0 46H1000 M0 88H1000"
                stroke="var(--line)"
                strokeDasharray="4 4"
                vectorEffect="non-scaling-stroke"
              />
              {bands.map(({ start, end, path }) => (
                <g key={start}>
                  {end > start && (
                    <path d={path + ' L' + end + ',88 L' + start + ',88 Z'} fill={'url(#' + gradient + ')'} />
                  )}
                  <path
                    d={path}
                    stroke="var(--accent)"
                    strokeWidth={start === end ? 4 : 2}
                    vectorEffect="non-scaling-stroke"
                    fill="none"
                    strokeLinecap="round"
                  />
                </g>
              ))}
            </svg>
            {hasData ? (
              <>
                <i style={{ left: pos(index) + '%' }}>
                  {points[index] != null && (
                    <b style={{ top: (88 - (84 * points[index]) / scale) / 0.92 + '%' }} />
                  )}
                </i>
                <small className="pf-scale">{formatValue(key, scale)}</small>
              </>
            ) : (
              <span>{tr('当前时段无该指标样本')}</span>
            )}
          </div>
          <div className="pf-axis">
            <time>{stamp(rows[0].time, true)}</time>
            <time>{stamp(latest.time, true)}</time>
          </div>
        </div>
      </div>
      <div className="pf-footer">
        <details>
          <summary>
            <ChevronDown size={14} />
            {tr('周期明细')}
            <span>
              {tr('当前通话')} {sample.calls}
            </span>
            <span>
              {tr('下行在途')} {formatValue('pendingBytes', sample.pendingBytes)}
            </span>
            <span>
              {tr('丢弃帧')} {sample.droppedFrames}
            </span>
          </summary>
          <div>
            {metrics.map((k) => (
              <button key={k} aria-pressed={key === k} onClick={() => change({ ...cursor, key: k })}>
                {tr(label(k))}
                <b>{formatValue(k, measure(sample, k))}</b>
              </button>
            ))}
          </div>
        </details>
        <button className="btn sm" onClick={() => open(sample)}>
          {tr('同期轮次')}
          <ArrowUpRight size={13} />
        </button>
      </div>
    </>
  )
})

function Nearby({ sample, state, go, close }: { sample: Sample; close: () => void } & Props) {
  const tr = useT()
  const [count, more] = useState(20)
  const [rows] = useState(() => turnsInSample(state, sample))
  return (
    <Modal title={tr('同期轮次')} onClose={close}>
      <div className="pf-nearby">
        <p>
          {stamp(sample.time - sample.elapsedMs, true)} – {stamp(sample.time, true)} ·{' '}
          {tr('按原话或关联事件时间匹配，不表示该轮等于 P95。')}
        </p>
        {rows.slice(0, count).map((t) => (
          <button key={t.id} onClick={() => go('quality', t.id, 'metrics')}>
            <small>
              {t.name} · {tr('轮次')} {t.ordinal}
            </small>
            <span>{t.text || tr('查看轮次')}</span>
          </button>
        ))}
        {!rows.length && <p>{tr('此周期没有可关联的轮次')}</p>}
        {rows.length > count && <button onClick={() => more(count + 20)}>{tr('加载更多')}</button>}
      </div>
    </Modal>
  )
}

const exportState = {
  off: '仅本地采样',
  active: 'OTel 已启用',
  error: 'OTel 导出异常',
  overloaded: 'OTel 队列过载',
} as const

export function PerformancePanel({ state, go }: Props) {
  const tr = useT()
  const { report, failed, reload } = useSamples()
  const [cursor, change] = useVisitState<Cursor>('performance.cursor', { minutes: 0 })
  const [period, open] = useState<Sample>()
  const loss = report?.traceLoss
  return (
    <section className="panel pf-panel" aria-label={tr('实时性能')}>
      <div className="pf-head">
        <ChartSpline size={16} />
        <b>{tr('实时性能')}</b>
        {report && (
          <small>
            {number(report.intervalMs / 1000)} s ·{' '}
            <span data-status={report.exporter}>{tr(exportState[report.exporter])}</span>
            {report.exporter !== 'off' && ' · ' + number(report.traceRatio * 100) + '%'}
            {loss && loss.stages + loss.roots + loss.failed > 0 && (
              <span>
                {' · '}
                {tr('进程累计')}
                {' · '}
                {tr('排队丢弃阶段跨度')} {number(loss.stages)}
                {' · '}
                {tr('丢弃根跨度')} {number(loss.roots)}
                {' · '}
                {tr('导出失败跨度')} {number(loss.failed)}
              </span>
            )}
          </small>
        )}
      </div>
      {failed ? (
        <p role="alert">
          {tr('性能采样读取失败')}{' '}
          <button className="btn sm" onClick={reload}>
            {tr('重试')}
          </button>
        </p>
      ) : !report?.samples.length ? (
        <p role="status">{tr(report ? '等待首个采样周期结束' : '正在加载')}</p>
      ) : (
        <Chart
          interval={report.intervalMs}
          samples={report.samples}
          cursor={cursor}
          change={change}
          open={open}
        />
      )}
      {period && <Nearby sample={period} state={state} go={go} close={() => open(undefined)} />}
    </section>
  )
}
