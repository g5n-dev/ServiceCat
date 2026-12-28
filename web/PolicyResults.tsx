import { ShareBar } from './ShareBar'
import { useContext } from 'react'
import { ArrowUpRight, ArrowRight, ChevronDown, ListChecks } from 'lucide-react'
import type { Comparison, ComparisonRow, PolicyOutcome, PolicyReport, PolicyStats } from '../quality'
import type { Policy, State } from '../shared'
import { Language, useT } from './i18n'
import { useVisitState } from './navigation'
import { statuses, type PageProps } from './ui'

export const fields = {
  agentId: '生效范围',
  minConfidence: '最低置信度',
  approval: '审批方式',
  allowPredict: '允许预测',
  allowInterrupt: '允许打断',
  timeoutMs: '执行超时',
  retries: '失败重试',
  maxConcurrent: '并发上限',
} satisfies Record<keyof Policy, string>

const metrics = {
  passed: '通过用例',
  approval: '需审批用例',
  blocked: '拦截用例',
  calls: '计划调用次数',
  predictions: '可提前查询',
} satisfies Record<keyof PolicyStats, string>

export const changes = {
  regressed: '回退',
  improved: '改善',
  changed: '计划变化',
  same: '无变化',
}
export const difference = (a: Policy, b: Policy) =>
  (Object.keys(fields) as (keyof Policy)[]).filter((k) => a[k] !== b[k])
export const pct = (n: number) => Number((n * 100).toFixed(2)) + '%'
type Context = Pick<PageProps, 'go' | 'state'>
type Pair = { baseline: Policy; candidate: Policy }

export function Differences({ baseline, candidate, state }: Pair & { state: State }) {
  const tr = useT()
  const keys = difference(baseline, candidate)
  function label(policy: Policy, k: keyof Policy) {
    const val = policy[k]
    if (k === 'agentId') return val ? state.agents.find((a) => a.id === val)?.name || val : tr('全部智能体')
    if (k === 'approval') return tr(val === 'all' ? '全部操作' : '写入与风险操作')
    if (k === 'minConfidence') return pct(policy.minConfidence)
    if (typeof val === 'boolean') return tr(val ? '已启用' : '已停用')
    return typeof val === 'number' && !Number.isFinite(val)
      ? '—'
      : String(val) + (k === 'timeoutMs' ? ' ms' : '')
  }
  if (!keys.length) return <p className="muted">{tr('候选参数与线上一致。')}</p>
  return (
    <div className="pc-diff">
      {keys.map((k) => (
        <div key={k}>
          <span>{tr(fields[k])}</span>
          <div>
            <span>
              <mark data-diff="before">{label(baseline, k)}</mark>
            </span>
            <ArrowRight size={13} />
            <b>
              <mark data-diff="after">{label(candidate, k)}</mark>
            </b>
          </div>
        </div>
      ))}
    </div>
  )
}

export function Stats({ item }: { item: PolicyReport }) {
  const tr = useT()
  return (
    <table className="pc-metrics">
      <thead>
        <tr>
          <th scope="col">{tr('评测指标')}</th>
          <th scope="col">{tr('线上')}</th>
          <th scope="col">{tr('候选')}</th>
          <th scope="col">{tr('差值')}</th>
        </tr>
      </thead>
      <tbody>
        {(Object.keys(metrics) as (keyof PolicyStats)[]).map((k) => {
          const delta = item.next[k] - item.live[k]
          return (
            <tr key={k}>
              <th scope="row">{tr(metrics[k])}</th>
              <td>{item.live[k]}</td>
              <td>
                <b>{item.next[k]}</b>
              </td>
              <td
                className={!delta ? 'muted' : k !== 'passed' ? '' : delta > 0 ? 'pc-positive' : 'pc-negative'}
              >
                {delta > 0 ? '+' : ''}
                {delta}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function Outcome({ value, title }: { value: PolicyOutcome; title: string }) {
  const tr = useT()
  const step = (text: string) =>
    text
      .split(' · ')
      .map((t) => tr(t === '识别' ? '意图识别' : t))
      .join(' · ')
  return (
    <section className="pc-outcome">
      <div className="pc-bar">
        <h4>{tr(title)}</h4>
        <span className={'tag ' + (value.passed ? 'green' : 'red')}>
          {tr(value.passed ? '已通过' : '未通过')}
        </span>
      </div>
      <code>
        {value.actual} · {pct(value.confidence)}
      </code>
      <div className="pc-flex">
        <span>{tr(statuses[value.status] || value.status)}</span>
        {value.approval && <span className="tag orange">{tr('需审批')}</span>}
        {value.blocked && value.status !== 'blocked' && <span className="tag red">{tr('已拦截')}</span>}
      </div>
      {value.reason && <p>{step(value.reason)}</p>}
      <h4>{tr('执行计划')}</h4>
      {value.steps.length ? (
        <ol>
          {value.steps.map((s, i) => (
            <li key={i}>{step(s)}</li>
          ))}
        </ol>
      ) : (
        <span>—</span>
      )}
      <h4>{tr('计划调用')}</h4>
      <code>{value.calls.join(' → ') || '—'}</code>
    </section>
  )
}

export function Cases({
  report,
  state,
  go,
  paired = false,
}: Context & { report: Pick<Comparison, 'rows' | 'id' | 'total'>; paired?: boolean }) {
  const tr = useT()
  const [filter, pick] = useVisitState('quality.compare.filter.' + report.id, 'all')
  const [query, search] = useVisitState('quality.compare.search.' + report.id, '')
  const [expanded, expand] = useVisitState('quality.compare.expanded.' + report.id, '')
  const [limit, show] = useVisitState('quality.compare.limit.' + report.id, 40)
  const names = new Map(state.agents.map((a) => [a.id, a.name]))
  const [sourceFilter, chooseSource] = useVisitState('quality.compare.source.' + report.id, '')
  const [agentFilter, chooseAgent] = useVisitState('quality.compare.agent.' + report.id, '')
  const agents = new Map(
    report.rows.map((row) => [row.agentId, row.agentName || names.get(row.agentId) || row.agentId]),
  )
  const order = Object.keys(changes)
  const rows = report.rows
    .filter((row) => {
      if ((sourceFilter && row.source !== sourceFilter) || (agentFilter && agentFilter !== row.agentId))
        return false
      if (filter === 'failed' ? row.candidate.passed : filter !== 'all' && filter !== row.change) return false
      return [
        row.text,
        row.expected,
        agents.get(row.agentId),
        row.id,
        row.sessionId,
        row.messageId,
        row.live.actual,
        row.candidate.actual,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    })
    .sort((a, b) => order.indexOf(a.change) - order.indexOf(b.change))
  function source(row: ComparisonRow) {
    if (row.source === 'badcase') go('quality', row.id, 'cases')
    else go('evaluations', row.id)
  }
  return (
    <section className="panel pc-cases">
      <header className="pc-bar">
        <h2>
          <ListChecks size={17} />
          {tr('用例明细')}{' '}
          <small>
            {rows.length} / {report.total}
          </small>
        </h2>
        <div className="pc-flex pc-filters">
          <select
            aria-label={tr('样本来源')}
            value={sourceFilter}
            onChange={(e) => chooseSource(e.target.value)}
          >
            <option value="">{tr('全部来源')}</option>
            <option value="evaluation">
              {tr('测试用例')} · {report.rows.filter((r) => r.source === 'evaluation').length}
            </option>
            <option value="badcase">
              {tr('Badcase')} · {report.rows.filter((r) => r.source === 'badcase').length}
            </option>
          </select>
          {agents.size > 1 && (
            <select
              aria-label={tr('筛选智能体')}
              value={agentFilter}
              onChange={(e) => chooseAgent(e.target.value)}
            >
              <option value="">{tr('全部智能体')}</option>
              {[...agents].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
          <input
            type="search"
            placeholder={tr('搜索语句或意图')}
            aria-label={tr('搜索语句或意图')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <select aria-label={tr('筛选评测结果')} value={filter} onChange={(e) => pick(e.target.value)}>
            <option value="all">{tr('全部用例')}</option>
            <option value="failed">{tr('候选未通过')}</option>
            {Object.entries(changes).map(([k, label]) => (
              <option key={k} value={k}>
                {tr(label)}
              </option>
            ))}
          </select>
        </div>
      </header>
      {!rows.length && <div className="empty">{tr('没有匹配的用例')}</div>}
      {rows.slice(0, limit).map((row) => {
        const key = row.source + '/' + row.id
        const open = key === expanded
        const origin =
          row.source === 'badcase'
            ? state.badCases?.find((c) => c.id === row.id)
            : state.evaluations.find((c) => c.id === row.id)
        const edited =
          origin &&
          (origin.expected !== row.expected || origin.text !== row.text || origin.agentId !== row.agentId)
        return (
          <article key={key} className="pc-case">
            <button className="pc-case-head" aria-expanded={open} onClick={() => expand(open ? '' : key)}>
              <span>
                <b>{row.text}</b>
                <small>
                  {agents.get(row.agentId) || row.agentId} ·{' '}
                  {tr(row.source === 'badcase' ? 'Badcase' : '测试用例')} · {tr('预期意图')}{' '}
                  <code>{row.expected}</code>
                </small>
              </span>
              <span className="pc-result">
                <span
                  className={
                    'tag ' + { improved: 'green', regressed: 'red', changed: 'orange', same: '' }[row.change]
                  }
                >
                  {tr(changes[row.change])}
                </span>
                <span className={row.candidate.passed ? 'pc-positive' : 'pc-negative'}>
                  {tr(row.candidate.passed ? '已通过' : '未通过')}
                </span>
                <ChevronDown size={15} />
              </span>
            </button>
            {open && (
              <div className="pc-body">
                <div className="pc-pair">
                  <Outcome title={paired ? '对照实验' : '线上'} value={row.live} />
                  <Outcome title={paired ? '本次实验' : '候选'} value={row.candidate} />
                </div>
                <div className="pc-flex">
                  {row.messageId && (
                    <button className="btn sm" onClick={() => go('quality', row.messageId, 'metrics')}>
                      {tr('查看轮次')} <ArrowUpRight size={14} />
                    </button>
                  )}
                  {origin ? (
                    <button className="btn sm" onClick={() => source(row)}>
                      {tr(row.source === 'badcase' ? '查看 Badcase' : '查看测试用例')}
                      <ArrowUpRight size={14} />
                    </button>
                  ) : (
                    <small>{tr('来源已移除，保留当时的评测结果。')}</small>
                  )}
                  {edited && <small>{tr('来源已修改，此处显示评测时的版本。')}</small>}
                </div>
              </div>
            )}
          </article>
        )
      })}
      {rows.length > limit && (
        <button className="btn sm pc-more" onClick={() => show(limit + 40)}>
          {tr('加载更多')}
        </button>
      )}
    </section>
  )
}

export function useReportTime() {
  const formatter = new Intl.DateTimeFormat(useContext(Language), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  return formatter.format
}

export function PassRates({ report }: { report: PolicyReport }) {
  const tr = useT()
  return (
    <div className="pc-rates">
      {(
        [
          ['线上', report.live.passed],
          ['候选', report.next.passed],
        ] as const
      ).map(([label, n]) => (
        <div key={label}>
          <b>{tr(label)}</b>
          <ShareBar className="pc-track" value={n} total={report.total} />
          <span>
            {n} / {report.total}
          </span>
          <strong>{report.total ? pct(n / report.total) : '—'}</strong>
        </div>
      ))}
    </div>
  )
}
