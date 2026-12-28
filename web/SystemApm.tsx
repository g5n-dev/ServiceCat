import { useMemo, type ReactNode } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, Activity, RotateCcw } from 'lucide-react'
import { recentCalls, callSummary, type CallState } from '../systemApm'
import { format, type PageProps } from './ui'
import { formatCount, estimateNote } from './tokenText'
import { sceneLabels } from './TokenUsage'
import { useT } from './i18n'
import { navigateHash, useVisitState } from './navigation'
import { DashboardFilter, matchesSession, ranges, type Drilldown } from './DashboardFilter'
import './system-apm.css'

const states: Record<CallState, string> = {
  success: '调用成功',
  failed: '调用失败',
  interrupted: '已打断',
  incomplete: '未完成',
  discarded: '候选未选中',
}
const tones: Record<CallState, string> = {
  success: 'green',
  failed: 'red',
  interrupted: 'orange',
  incomplete: '',
  discarded: '',
}
const initial = { model: '', scene: '', result: '', page: 0 }
const pageSize = 10
const ms = (value?: number) => (value == null ? '—' : value.toLocaleString('en-US') + ' ms')

export function SystemApm({ state, go, external }: PageProps & { external?: ReactNode }) {
  const tr = useT()
  const [filters, change] = useVisitState('system.apm.filters', initial)
  const { model, scene, result } = filters
  const [scope, setScope] = useVisitState<Drilldown | undefined>('dashboard.filter', undefined)
  const { calls: available, receipts } = useMemo(() => recentCalls(state.events), [state.events])
  const sessions = useMemo(() => new Map(state.sessions.map((s) => [s.id, s])), [state.sessions])
  const cutoff = scope ? Date.now() - ranges[scope.range] : 0
  const calls = scope
    ? available.filter((c) => {
        if (c.event.time < cutoff) return false
        if ((scope.metric === 'tokens' || scope.metric === 'sessionCalls') && c.status !== 'success')
          return false
        if (scope.metric === 'latency' && c.duration === undefined) return false
        if (scope.metric === 'success' && c.status !== 'success' && c.status !== 'failed') return false
        if (scope.metric !== 'sessionCalls' && scope.source === 'all' && !scope.agent) return true
        const s = sessions.get(c.event.sessionId)
        return s && s.updatedAt >= cutoff && matchesSession(s, scope)
      })
    : available
  const rows = useMemo(
    () =>
      calls.filter(
        (c) =>
          (!model || model === c.variant) &&
          (!scene || scene === c.scene) &&
          (!result || result === c.status),
      ),
    [calls, model, scene, result],
  )
  const { counts, successRate, duration, first, tokens } = useMemo(() => callSummary(rows), [rows])
  const tokenReceipts = counts.success + counts.discarded
  const models = new Map(calls.map((c) => [c.variant, c]))
  const aliases = new Map(state.models.map((m) => [m.id, m.name]))
  const pages = Math.ceil(rows.length / pageSize)
  const page = Math.max(0, Math.min(filters.page, pages - 1))
  const tokenTotals = [
    ['input', '输入', tokens.inputs],
    ['output', '输出', tokens.outputs],
    ['total', '总 Token', tokens.totals],
  ] as const
  const statuses = Object.keys(states) as CallState[]
  return (
    <div className="page sap-page">
      <header className="page-head">
        <div>
          <h1>{tr('系统 APM')}</h1>
          <p>{tr('查看工作区最近 3,000 条事件中的模型调用。外部系统数据需单独接入。')}</p>
        </div>
        <button className="btn" onClick={() => go('evaluations', undefined, 'evidence')}>
          {tr('分层评测')}
          <ArrowUpRight size={15} />
        </button>
      </header>
      {external}
      <section className="sap-local">
        {scope && (
          <DashboardFilter
            scope={scope}
            agent={state.agents.find((a) => a.id === scope.agent)?.name}
            clear={() => setScope(undefined)}
          />
        )}
        <header className="sap-bar">
          <h2>
            <Activity size={17} />
            {tr('工作区模型调用')}
          </h2>
          <div className="sap-filters">
            <select
              aria-label={tr('筛选模型')}
              value={model}
              onChange={(e) => change({ ...filters, model: e.target.value, page: 0 })}
            >
              <option value="">{tr('全部模型')}</option>
              {model && !models.has(model) && <option value={model}>{tr('已超出事件窗口')}</option>}
              {[...models].map(([id, c]) => (
                <option key={id} value={id}>
                  {[aliases.get(c.modelId), c.model, c.modelId]
                    .filter((v, i, a) => v && a.indexOf(v) === i)
                    .join(' · ') || tr('未记录')}
                </option>
              ))}
            </select>
            <select
              aria-label={tr('筛选调用来源')}
              value={scene}
              onChange={(e) => change({ ...filters, scene: e.target.value, page: 0 })}
            >
              <option value="">{tr('全部来源')}</option>
              {Object.entries(sceneLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
            <select
              aria-label={tr('筛选调用结果')}
              value={result}
              onChange={(e) => change({ ...filters, result: e.target.value, page: 0 })}
            >
              <option value="">{tr('全部结果')}</option>
              {statuses.map((key) => (
                <option key={key} value={key}>
                  {tr(states[key])}
                </option>
              ))}
            </select>
            {(model || scene || result) && (
              <button className="btn sm" onClick={() => change(initial)}>
                <RotateCcw size={13} />
                {tr('重置筛选')}
              </button>
            )}
          </div>
        </header>
        <p className="sap-note">
          {tr('仅统计已记录的服务调用，排除本地规则与沙盒模拟。非会话来源可能仅记录成功结果。')}
          {!scope && !!receipts && (
            <>
              {' '}
              {tr('另有个人配对回执，无法核实上游调用次数，未计入。')} ({receipts})
            </>
          )}
        </p>
        {!rows.length ? (
          <section className="panel sap-empty">
            <h3>{tr(available.length ? '没有符合条件的调用' : '近期事件未采集到模型调用')}</h3>
            <p>
              {tr(
                available.length
                  ? '请调整模型、来源或结果筛选。'
                  : '通过已启用的模型完成一次会话或话术预览。外部调用可在分层评测中导入。',
              )}
            </p>
          </section>
        ) : (
          <>
            <div className="panel sap-stats">
              <div>
                <span>{tr('调用次数')}</span>
                <b>{rows.length}</b>
                <small>
                  {tr('调用成功')} {counts.success} · {tr('调用失败')} {counts.failed}
                </small>
              </div>
              <div>
                <span>{tr('成功率')}</span>
                <b>{successRate === null ? '—' : Number((successRate * 100).toFixed(2)) + '%'}</b>
                <small>
                  {tr('已打断')} {counts.interrupted} · {tr('未完成')} {counts.incomplete}
                </small>
              </div>
              {tokenTotals.map(([field, label, measured]) => (
                <div key={field}>
                  <span>
                    {tr(label)}
                    {field !== 'total' ? ' Token' : ''}
                  </span>
                  <b>{formatCount(tokens, field, measured < tokenReceipts)}</b>
                  <small>
                    {tr('有数值')} {measured} / {tokenReceipts}
                  </small>
                </div>
              ))}
            </div>
            <section className="panel sap-times">
              <table>
                <thead>
                  <tr>
                    <th>{tr('调用延迟')}</th>
                    <th>{tr('样本数')}</th>
                    <th>P50</th>
                    <th>P95</th>
                    <th>P99</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ['首个 Token', first],
                      ['总历时', duration],
                    ] as const
                  ).map(([label, t]) => (
                    <tr key={label}>
                      <th scope="row">{tr(label)}</th>
                      <td>{t.n}</td>
                      <td>{ms(t.p50)}</td>
                      <td>{ms(t.p95)}</td>
                      <td>{ms(t.p99)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="sap-note">
                {counts.discarded
                  ? tr('未选中的并行结果仅计入 Token 用量，不计入响应耗时和成功率。')
                  : tr(
                      '成功率仅按成功和失败计算。延迟分位仅使用有计时的事件。Token 仅汇总成功调用，— 为未记录，≈ 为估算，≥ 为不完整合计。',
                    )}
              </p>
            </section>
            <section className="panel sap-list">
              <header className="sap-bar">
                <h2>{tr('模型调用明细')}</h2>
                <small>
                  {rows.length} / {calls.length}
                </small>
              </header>
              {rows.slice(page * pageSize, (page + 1) * pageSize).map((call) => {
                const { event: e, usage, status } = call
                const session = sessions.get(e.sessionId)
                const reason = status === 'failed' && typeof e.data.error === 'string' ? e.data.error : ''
                return (
                  <article key={e.id} className="sap-call" data-status={status}>
                    <div className="sap-identity">
                      <div>
                        <span className={'tag ' + tones[status]}>{tr(states[status])}</span>
                        <b>{call.model || call.modelId || tr('未记录')}</b>
                      </div>
                      <small>
                        {tr(sceneLabels[call.scene])} · {format(e.time)}
                      </small>
                      <small>
                        {[e.data.provider, aliases.get(call.modelId), call.modelId]
                          .filter((v) => typeof v === 'string' && v)
                          .join(' · ')}
                      </small>
                      {reason && <p>{tr(reason)}</p>}
                    </div>
                    <div className="sap-time">
                      <span>
                        {tr('总历时')} <b>{ms(call.duration)}</b>
                      </span>
                      <span>
                        {tr('首个 Token')} {ms(call.first)}
                      </span>
                    </div>
                    <div className="sap-volume">
                      <b>{formatCount(usage, 'total')} Token</b>
                      <span>
                        {tr('输入')} {formatCount(usage, 'input')} · {tr('输出')}{' '}
                        {formatCount(usage, 'output')}
                      </span>
                      {!!usage?.estimated?.length && <small>{tr(estimateNote(usage))}</small>}
                    </div>
                    <div className="sap-actions">
                      {session && (
                        <button
                          className="btn sm"
                          onClick={() =>
                            navigateHash(
                              'trace/' +
                                encodeURIComponent(session.id) +
                                '?view=apm&node=' +
                                encodeURIComponent(e.id),
                            )
                          }
                        >
                          {tr('查看会话 APM')}
                          <ArrowUpRight size={13} />
                        </button>
                      )}
                      <details>
                        <summary>{tr('事件标识')}</summary>
                        <span>Trace ID</span>
                        <code>{e.traceId || '—'}</code>
                        <span>Event ID</span>
                        <code>{e.id}</code>
                      </details>
                    </div>
                  </article>
                )
              })}
              {pages > 1 && (
                <footer>
                  <button
                    className="btn sm"
                    aria-label={tr('上一页')}
                    disabled={page === 0}
                    onClick={() => change({ ...filters, page: page - 1 })}
                  >
                    <ChevronLeft size={15} />
                  </button>
                  <span>
                    {page + 1} / {pages}
                  </span>
                  <button
                    className="btn sm"
                    aria-label={tr('下一页')}
                    disabled={page + 1 === pages}
                    onClick={() => change({ ...filters, page: page + 1 })}
                  >
                    <ChevronRight size={15} />
                  </button>
                </footer>
              )}
            </section>
          </>
        )}
      </section>
    </div>
  )
}
