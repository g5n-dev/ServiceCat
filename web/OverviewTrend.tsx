import { ChartLine, ChartPaint } from './ChartPaint'
import { ButtonGroup, moveButtonFocus } from './ButtonGroup'
import { useId, useState } from 'react'
import {
  ChartColumn,
  ChartSpline,
  ChartNoAxesCombined,
  ChevronRight,
  Download,
  TableProperties,
} from 'lucide-react'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { chartScale, trendCsv, type activity, type Bin, type Range, type Series } from './overviewData'
import { Empty, format, Modal, stamp } from './ui'
import './overview-trend.css'

const fields: Series[] = ['created', 'messages']
const tone = { created: 'jade', messages: 'ocean' }
const labels = { created: '新增会话', messages: '客户消息' }
const steps = { hour: '每 5 分钟', day: '每 2 小时', week: '每 24 小时', month: '每 48 小时' }

function chartTime(at: number, range: Range) {
  if (range === 'hour' || range === 'day') return stamp(at)
  const date = new Date(at)
  return date.getMonth() + 1 + '/' + date.getDate()
}
export function interval(bin: Bin, range: Range) {
  return chartTime(bin.start, range) + ' – ' + chartTime(bin.end, range)
}

type Props = Pick<ReturnType<typeof activity>, 'bins' | 'totals'> & {
  range: Range
  slot?: number
  series?: Series
  source: string
  choose: (slot?: number, series?: Series) => void
}

// Shape-preserving cubic segments. Keep each peak, flat and zero interval
// on its observed level, including when two series overlap.
function Curve({ bins, field, ceiling }: { bins: Bin[]; field: Series; ceiling: number }) {
  const id = useId()
  const step = 1000 / bins.length
  const levels = bins.map((bin) => 100 - (100 * bin[field]) / ceiling)
  function slope(i: number) {
    const left = levels[i] - levels[i - 1],
      right = levels[i + 1] - levels[i]
    if (!i) return right
    if (i === levels.length - 1) return left
    return left * right > 0 ? (2 * left * right) / (left + right) : 0
  }
  const path = levels
    .map((y, i) => {
      const x = (i + 0.5) * step
      if (!i) return 'M' + x + ' ' + y
      return (
        'C' +
        [x - (2 * step) / 3, levels[i - 1] + slope(i - 1) / 3, x - step / 3, y - slope(i) / 3, x, y].join(' ')
      )
    })
    .join(' ')
  return (
    <g className={'trend-curve ' + field} data-chart-tone={tone[field]}>
      <ChartPaint id={id} />
      <path d={path + ' L' + (1000 - step / 2) + ' 100 L' + step / 2 + ' 100Z'} fill={'url(#' + id + ')'} />
      <ChartLine path={path} paint={id} />
    </g>
  )
}

function exportTrend(bins: Bin[]) {
  const url = URL.createObjectURL(new Blob([trendCsv(bins)], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'servicecat-trend-' + new Date(bins[0].start).toISOString().replaceAll(':', '-') + '.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function Trend({ bins, totals, range, series, slot, source, choose }: Props) {
  const tr = useT()
  const [mode, setMode] = useVisitState<'mixed' | 'line' | 'bar'>('report.trend', 'mixed')
  const [hover, point] = useState<number>()
  const [detail, show] = useState(false)
  const enabled = fields.filter((field) => !series || field === series)
  const curve = (f: Series) => mode === 'line' || (mode === 'mixed' && f === 'messages')
  const peak = Math.max(...bins.flatMap((bin) => enabled.map((f) => bin[f])))
  const { ceiling, step } = chartScale(peak)
  const peakAt = bins.findLastIndex((bin) => enabled.some((field) => bin[field] === peak))
  const peakSeries = enabled.findLast((field) => bins[peakAt]?.[field] === peak)
  const caption = (bin: Bin) =>
    interval(bin, range) + ' · ' + enabled.map((f) => tr(labels[f]) + ' ' + bin[f]).join(' · ')
  return (
    <section className="panel ad-block ov-trend">
      <div className="ad-between">
        <h2>
          <ChartSpline size={18} />
          {tr('会话趋势')}
        </h2>
        <div className="trend-tools">
          <span className="ad-hint">{tr(steps[range])}</span>
          <ButtonGroup className="trend-mode" aria-label={tr('图表类型')}>
            <button
              aria-label={tr('组合图')}
              title={tr('组合图')}
              aria-pressed={mode === 'mixed'}
              onClick={() => {
                point(undefined)
                setMode('mixed')
              }}
            >
              <ChartNoAxesCombined size={16} />
            </button>
            <button
              aria-label={tr('趋势图')}
              title={tr('趋势图')}
              aria-pressed={mode === 'line'}
              onClick={() => {
                point(undefined)
                setMode('line')
              }}
            >
              <ChartSpline size={16} />
            </button>
            <button
              aria-label={tr('柱状图')}
              title={tr('柱状图')}
              aria-pressed={mode === 'bar'}
              onClick={() => {
                point(undefined)
                setMode('bar')
              }}
            >
              <ChartColumn size={16} />
            </button>
          </ButtonGroup>
          <button
            className="icon-btn"
            title={tr('分时明细')}
            aria-label={tr('分时明细')}
            onClick={() => show(true)}
          >
            <TableProperties size={16} />
          </button>
        </div>
      </div>
      <ButtonGroup className="trend-series" aria-label={tr('筛选趋势指标')}>
        {fields.map((field) => (
          <button
            key={field}
            data-chart-tone={tone[field]}
            data-curved={curve(field) || undefined}
            aria-pressed={enabled.includes(field)}
            title={tr('单独查看，再次点击恢复对比')}
            onClick={() => choose(slot, series === field ? undefined : field)}
          >
            <i />
            {tr(labels[field])}
            <strong>{totals[field]}</strong>
          </button>
        ))}
      </ButtonGroup>
      {peak ? (
        <div className="ad-plot" data-mode={mode}>
          <div className="ad-gridlines" aria-hidden="true">
            {Array.from({ length: ceiling / step + 1 }, (_, i) => (
              <span key={i} style={{ bottom: (100 * step * i) / ceiling + '%' }}>
                <i>{step * i}</i>
              </span>
            ))}
          </div>
          {enabled.some(curve) && (
            <svg
              key={mode}
              data-compare={(mode === 'line' && enabled.length === 2) || undefined}
              className="trend-chart"
              aria-hidden="true"
              viewBox="0 0 1000 100"
              preserveAspectRatio="none"
            >
              {enabled.filter(curve).map((f) => (
                <Curve key={f} field={f} bins={bins} ceiling={ceiling} />
              ))}
            </svg>
          )}
          <div className="ad-bars" onPointerLeave={() => point(undefined)} onKeyDown={moveButtonFocus}>
            {bins.map((bin, i) => (
              <button
                key={i}
                aria-pressed={slot === i}
                aria-label={caption(bin)}
                tabIndex={i === (slot ?? 0) ? 0 : -1}
                onPointerEnter={(e) => {
                  if (e.pointerType !== 'touch') point(i)
                }}
                onFocus={(e) => {
                  if (e.target.matches(':focus-visible')) point(i)
                }}
                onBlur={() => point(undefined)}
                onClick={() => choose(slot === i ? undefined : i, series)}
              >
                {enabled.map((f) => (
                  <i
                    data-chart-tone={tone[f]}
                    className={curve(f) ? 'trend-point' : 'trend-bar'}
                    key={f}
                    style={{ height: (100 * bin[f]) / ceiling + '%' }}
                    data-peak={(i === peakAt && f === peakSeries) || undefined}
                  >
                    {i === peakAt && f === peakSeries && <b aria-hidden="true">{peak}</b>}
                  </i>
                ))}
                <time>{chartTime(bin.start, range)}</time>
              </button>
            ))}
          </div>
          {hover !== undefined && bins[hover] && (
            <div
              aria-hidden="true"
              className="trend-tip"
              style={{
                left: (100 * (hover + 0.5)) / bins.length + '%',
                transform: hover >= bins.length / 2 ? 'translateX(calc(-100% - 9px))' : 'translateX(9px)',
              }}
            >
              <b>{interval(bins[hover], range)}</b>
              {enabled.map((f) => (
                <span key={f} data-chart-tone={tone[f]}>
                  <i />
                  {tr(labels[f])}
                  <strong>{bins[hover][f]}</strong>
                </span>
              ))}
            </div>
          )}
        </div>
      ) : (
        <Empty icon={ChartSpline}>{tr('所选时段暂无趋势数据')}</Empty>
      )}
      {detail && (
        <Modal title={tr('分时明细')} width={630} className="trend-details" onClose={() => show(false)}>
          <div className="ad-between">
            <b>
              {source} · {tr(steps[range])}
            </b>
            <button className="btn sm" onClick={() => exportTrend(bins)}>
              <Download size={15} />
              {tr('导出 CSV')}
            </button>
          </div>
          <p className="ad-hint">{tr('按本地时间分组，导出文件使用 UTC，仅含分时汇总。')}</p>
          <div className="trend-table">
            <table>
              <thead>
                <tr>
                  <th>{tr('时间范围')}</th>
                  <th>{tr('新增会话')}</th>
                  <th>{tr('客户消息')}</th>
                  <th aria-label={tr('查看会话')} />
                </tr>
              </thead>
              <tbody>
                {bins.map((bin, i) => (
                  <tr key={i}>
                    <td>
                      {format(bin.start)} – {format(bin.end)}
                    </td>
                    <td>{bin.created}</td>
                    <td>{bin.messages}</td>
                    <td>
                      <button
                        className="icon-btn"
                        disabled={!bin.created && !bin.messages}
                        aria-label={tr('查看会话') + ' ' + interval(bin, range)}
                        onClick={() => {
                          choose(i)
                          show(false)
                        }}
                      >
                        <ChevronRight size={16} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
    </section>
  )
}
