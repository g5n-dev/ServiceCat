import { useMemo } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, ChartColumn } from 'lucide-react'
import type { Comparison } from '../quality'
import { armResults, assignedOutcome, type Arm } from '../abResults'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import type { PageProps } from './ui'
import './ab-results.css'

type Props = { report: Comparison; go: PageProps['go'] }
const pageSize = 8
const format = (value: number | null, suffix = '', signed = false) => {
  if (value === null) return '—'
  const rounded = Number(value.toFixed(2))
  return (signed && rounded > 0 ? '+' : '') + rounded + suffix
}

export function ABResults({ report, go }: Props) {
  return report.ab ? <Results key={report.id} report={report} go={go} /> : null
}

function Results({ report, go }: Props) {
  const tr = useT()
  const [filters, set] = useVisitState('ab.results.' + report.id, {
    arm: '' as Arm | '',
    failed: false,
    page: 0,
  })
  const { arm, failed } = filters
  const metrics = useMemo(() => armResults(report.rows), [report.rows])
  const rows = useMemo(
    () =>
      report.rows.filter((row) => {
        const result = assignedOutcome(row)
        return result && (!arm || row.arm === arm) && (!failed || !result.passed)
      }),
    [arm, failed, report.rows],
  )
  const pages = Math.ceil(rows.length / pageSize)
  const page = Math.max(0, Math.min(filters.page, pages - 1))
  if (!report.ab) return null
  const { percent, unitsA, unitsB } = report.ab
  return (
    <section className="abr-results panel">
      <header>
        <h2>
          <ChartColumn size={17} />
          {tr('A/B 分组结果')}
        </h2>
        <span className="tag">{tr('离线实验')}</span>
      </header>
      <p className="abr-note">
        {tr('不分配线上流量。B 组目标占比')} {percent}% · {tr('分组单元')} A {unitsA} / B {unitsB}
      </p>
      <table className="abr-metrics">
        <thead>
          <tr>
            <th scope="col">{tr('评测指标')}</th>
            <th scope="col">A · {tr('线上')}</th>
            <th scope="col">B · {tr('候选')}</th>
            <th scope="col">B − A</th>
          </tr>
        </thead>
        <tbody>
          {metrics.map(({ key, label, a, b, delta, rate }) => (
            <tr key={key} data-metric={key} data-decline={key === 'passed' && delta != null && delta < 0}>
              <th scope="row">{tr(label)}</th>
              <td>{format(a, rate ? '%' : '')}</td>
              <td>{format(b, rate ? '%' : '')}</td>
              <td>{format(delta, rate ? ' pp' : '', true)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="abr-note">
        {tr('pp 表示百分点。各组按实际样本数计算，样本少时波动较大。结果仅描述差异，不能推断因果。')}
      </p>
      <div className="abr-filter">
        <select
          aria-label={tr('筛选实验组')}
          value={arm}
          onChange={(e) => set({ ...filters, arm: e.target.value as Arm | '', page: 0 })}
        >
          <option value="">{tr('全部分组')}</option>
          <option value="A">A · {tr('线上')}</option>
          <option value="B">B · {tr('候选')}</option>
        </select>
        <label>
          <input
            type="checkbox"
            checked={failed}
            onChange={(e) => set({ ...filters, failed: e.target.checked, page: 0 })}
          />
          {tr('只看未通过')}
        </label>
        <small aria-live="polite">
          {rows.length} / {report.rows.length}
        </small>
      </div>
      {!rows.length && <p className="abr-note">{tr('没有符合条件的分组样本')}</p>}
      {rows.slice(page * pageSize, (page + 1) * pageSize).map((row) => {
        const result = assignedOutcome(row)!
        return (
          <article key={row.source + '/' + row.id} className="abr-sample">
            <div>
              <strong>{row.arm}</strong>
              <span className={'tag ' + (result.passed ? 'green' : 'red')}>
                {tr(result.passed ? '已通过' : '未通过')}
              </span>
              {result.blocked && <span className="tag red">{tr('已拦截')}</span>}
              {result.approval && <span className="tag orange">{tr('需审批')}</span>}
              <span>{row.agentName || row.agentId}</span>
            </div>
            <p>{row.text}</p>
            <div>
              <span>
                {tr('预期意图')} <code>{row.expected}</code>
              </span>
              <span>
                {tr('实际意图')} <code>{result.actual || '—'}</code>
              </span>
            </div>
            {result.reason && (
              <div>
                {result.reason
                  .split(' · ')
                  .map((s) => tr(s))
                  .join(' · ')}
              </div>
            )}
            <div>
              <button
                type="button"
                onClick={() =>
                  row.source === 'badcase' ? go('quality', row.id, 'cases') : go('evaluations', row.id)
                }
              >
                {tr(row.source === 'badcase' ? '查看 Badcase' : '查看测试用例')}
                <ArrowUpRight size={13} />
              </button>
              {row.sessionId && (
                <button type="button" onClick={() => go('sessions', row.sessionId)}>
                  {tr('查看会话')}
                  <ArrowUpRight size={13} />
                </button>
              )}
              {row.messageId && (
                <button type="button" onClick={() => go('quality', row.messageId, 'metrics')}>
                  {tr('查看轮次')}
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </article>
        )
      })}
      {pages > 1 && (
        <footer>
          <button
            className="btn sm"
            type="button"
            aria-label={tr('上一页')}
            disabled={!page}
            onClick={() => set({ ...filters, page: page - 1 })}
          >
            <ChevronLeft size={15} />
          </button>
          <span>
            {page + 1} / {pages}
          </span>
          <button
            className="btn sm"
            type="button"
            aria-label={tr('下一页')}
            disabled={page + 1 === pages}
            onClick={() => set({ ...filters, page: page + 1 })}
          >
            <ChevronRight size={15} />
          </button>
        </footer>
      )}
    </section>
  )
}
