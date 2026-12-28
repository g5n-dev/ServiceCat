import { defaultAutomation } from '../qualityConfig'
import { useReportArchive } from './useReportArchive'
import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  CircleCheck,
  CircleX,
  GitCompareArrows,
  History,
  ListChecks,
  Play,
  SlidersHorizontal,
} from 'lucide-react'
import type { Comparison, PolicyReport, ComparisonRow } from '../quality'
import { pairSamples } from '../experimentPair'
import { api, type PageProps } from './ui'
import { useT } from './i18n'
import { seedVisitState, useVisitState, visit } from './navigation'
import { Cases, Differences, PassRates, Stats, useReportTime } from './PolicyResults'
import { metricLabels } from './qualityLabels'
import './experiments.css'

type Context = Pick<PageProps, 'state' | 'go'>
type Translator = ReturnType<typeof useT>
export const reportTitle = (r: PolicyReport, tr: Translator) =>
  r.name || tr('策略实验') + ' ' + r.id.slice(0, 8)
const precise = (v: number) => String(Number(v.toFixed(2)))
const rate = (n: number, total: number) => (total ? precise((n * 100) / total) + '%' : '—')
export function RunBadge({ report: r }: { report: PolicyReport }) {
  const tr = useT()
  if (!r.total) return <span className="tag">{tr('无样本')}</span>
  if (!r.checks?.length) return <span className="tag">{tr('未设阈值')}</span>
  const failed = r.checks.some((c) => !c.passed)
  return <span className={'tag ' + (failed ? 'red' : 'green')}>{tr(failed ? '指标未达标' : '指标达标')}</span>
}
export function ExperimentChecks({ report }: { report: PolicyReport }) {
  const tr = useT()
  if (!report.checks?.length && !report.excluded) return null
  return (
    <div className="exp-checks">
      {report.checks?.map(({ key, limit, actual, passed }) => {
        const sign = key.startsWith('min') ? '≥' : '≤'
        const unit = key.endsWith('Rate') ? '%' : ''
        const Icon = passed ? CircleCheck : CircleX
        return (
          <div key={key} className={passed ? '' : 'exp-fail'}>
            <Icon size={15} aria-label={tr(passed ? '已通过' : '未通过')} />
            <span>{tr(metricLabels[key])}</span>
            <b>{actual === null ? '—' : precise(actual) + unit}</b>
            <small>
              {tr('目标')} {sign} {limit}
              {unit}
            </small>
          </div>
        )
      })}
      {!!report.excluded && (
        <small>
          {tr('已排除待标注案例')} · {report.excluded}
        </small>
      )}
    </div>
  )
}
export function RecentExperiments({ state, go, history }: Context & { history: () => void }) {
  const tr = useT(),
    format = useReportTime()
  const items = state.policyReports?.filter((r) => r.sampleVersion).slice(0, 4)
  if (!items?.length) return null
  return (
    <section className="panel exp-recent">
      <header className="pc-bar">
        <h2>
          <History size={16} />
          {tr('最近实验')}
        </h2>
        <button className="op-link" onClick={history}>
          {tr('全部实验')}
          <ChevronRight size={14} />
        </button>
      </header>
      {items.map((item) => (
        <button key={item.id} className="exp-recent-row" onClick={() => go('quality', item.id, 'policy')}>
          <span>
            <b>{reportTitle(item, tr)}</b>
            <small>
              {format(item.at)} · {item.operator} ·{' '}
              {tr(item.source === 'scheduled' ? '定时复测' : '手动运行')}
            </small>
          </span>
          <span>
            {rate(item.live.passed, item.total)} <ArrowRight size={13} />{' '}
            <b>{rate(item.next.passed, item.total)}</b>
          </span>
          <RunBadge report={item} />
          <ChevronRight size={15} />
        </button>
      ))}
    </section>
  )
}

function useSnapshot(id: string) {
  const [loaded, set] = useState<{ id: string; report?: Comparison; error?: string }>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!id) return
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)])
    api<Comparison>('/quality/reports/' + encodeURIComponent(id), undefined, 'GET', signal)
      .then((report) => {
        if (!request.signal.aborted) set({ id, report })
      })
      .catch((e) => {
        if (!request.signal.aborted) set({ id, error: e.message })
      })
    return () => request.abort()
  }, [id, attempt])
  return {
    ...(id && loaded?.id === id ? loaded : {}),
    retry: () => {
      set(undefined)
      retry((n) => n + 1)
    },
  }
}

function ChangeList({ diff }: { diff: ReturnType<typeof pairSamples> }) {
  const tr = useT()
  const n = diff.added.length + diff.edited.length + diff.removed.length
  if (!n) return null
  function sample(r: ComparisonRow, side?: 'before' | 'after') {
    return (
      <span data-change={side}>
        {r.text}{' '}
        <code>
          {r.agentName || r.agentId} · {r.expected}
        </code>
      </span>
    )
  }
  return (
    <details className="exp-drift">
      <summary>
        {tr('已排除口径不同的样本')} · {tr('新增')} {diff.added.length} / {tr('移除')} {diff.removed.length} /{' '}
        {tr('已修改')} {diff.edited.length}
      </summary>
      {diff.edited.map(({ before, after }) => (
        <div key={'e' + before.source + before.id}>
          <b>{tr('已修改')}</b>
          <div>
            {sample(before, 'before')}
            <ArrowRight size={14} />
            {sample(after, 'after')}
          </div>
        </div>
      ))}
      {diff.added.map((r) => (
        <div key={'a' + r.source + r.id}>
          <b>{tr('新增')}</b>
          {sample(r, 'after')}
        </div>
      ))}
      {diff.removed.map((r) => (
        <div key={'r' + r.source + r.id}>
          <b>{tr('移除')}</b>
          {sample(r, 'before')}
        </div>
      ))}
    </details>
  )
}

function Paired({
  current,
  reference,
  ...context
}: Context & { current: Comparison; reference: Comparison }) {
  const tr = useT()
  const diff = useMemo(() => pairSamples(reference.rows, current.rows), [current, reference])
  const { rows } = diff
  const oldPass = rows.filter((r) => r.live.passed).length,
    newPass = rows.filter((r) => r.candidate.passed).length
  const delta = rows.length ? ((newPass - oldPass) * 100) / rows.length : 0
  const id = reference.id + '/' + current.id
  return (
    <>
      <div className="panel exp-paired">
        <h2>
          <GitCompareArrows size={17} />
          {tr('相同样本对比')}
        </h2>
        <p className="muted">
          {tr('仅对比两次实验的候选结果。样本编号、来源、智能体、原话和预期均相同才计入。')}
        </p>
        <div className="exp-kpis">
          <div>
            <small>{tr('共同样本')}</small>
            <b>{rows.length}</b>
          </div>
          <div>
            <small>{tr('通过率变化')}</small>
            <b>
              {rate(oldPass, rows.length)} <ArrowRight size={16} /> {rate(newPass, rows.length)}
            </b>
            {rows.length > 0 && (
              <small>
                {delta > 0 ? '+' : ''}
                {precise(delta)} {tr('个百分点')}
              </small>
            )}
          </div>
          <div>
            <small>{tr('改善')}</small>
            <b className="pc-positive">{rows.filter((r) => r.change === 'improved').length}</b>
          </div>
          <div>
            <small>{tr('回退')}</small>
            <b className="pc-negative">{rows.filter((r) => r.change === 'regressed').length}</b>
          </div>
        </div>
        <ChangeList diff={diff} />
        {!rows.length && <p>{tr('没有可比的共同样本。')}</p>}
      </div>
      {!!rows.length && <Cases key={id} report={{ id, rows, total: rows.length }} {...context} paired />}
    </>
  )
}

export function ExperimentDetail({ state, go, id }: Context & { id: string }) {
  const tr = useT(),
    format = useReportTime()
  const data = useSnapshot(id)
  const item = data.report
  const [previous, pick] = useVisitState('experiment.reference.' + id, '')
  const peer = useSnapshot(previous)
  const { reports: all, error: archiveError, retry } = useReportArchive(state.policyReports)
  const summary = all.find((r) => r.id === id)
  const [running, run] = useState(false)
  const [error, fail] = useState('')
  const back = () => (visit()?.previous ? history.back() : go('quality', undefined, 'policy'))
  async function rerun(report: Comparison) {
    if (running) return
    const href = location.href
    run(true)
    fail('')
    try {
      const result = await api<Comparison>(
        '/quality/compare',
        { policy: report.candidate, name: report.name, parentId: id },
        'POST',
        AbortSignal.timeout(30000),
      )
      if (location.href !== href) return
      go('quality', undefined, 'policy')
      seedVisitState('quality.report', result)
      seedVisitState('quality.name', result.name || '')
      seedVisitState('quality.parent', result.id)
      seedVisitState('quality.candidate', result.candidate)
    } catch (e) {
      fail(e instanceof Error ? e.message : '操作失败')
    } finally {
      run(false)
    }
  }
  return (
    <main className="page pc-page exp-page">
      <header className="page-head">
        <div>
          <h1>{item ? reportTitle(item, tr) : tr('实验详情')}</h1>
          {item && (
            <p>
              {format(item.at)} · {item.operator} ·{' '}
              {tr(item.source === 'scheduled' ? '定时复测' : '手动运行')} · #{item.id.slice(0, 8)}
            </p>
          )}
        </div>
        <div className="pc-flex">
          <button className="btn" onClick={back}>
            <ArrowLeft size={15} />
            {tr('返回')}
          </button>
          {item && state.release?.config.enabled && (
            <button className="btn" onClick={() => go('policies', item.id, 'release')}>
              {tr('检查上线门禁')}
            </button>
          )}
          {item && (
            <button
              className="btn"
              onClick={() => {
                const current = state.qualityAutomation
                go('quality', undefined, 'automation')
                if (!current?.config.retest || current.config.reportId !== item.id)
                  seedVisitState('qa.draft', {
                    revision: current?.revision ?? 0,
                    config: { ...(current?.config ?? defaultAutomation), retest: true, reportId: item.id },
                  })
              }}
            >
              <SlidersHorizontal size={15} />
              {tr('配置此实验复测')}
            </button>
          )}
          {item && (
            <button
              className="btn primary"
              disabled={running}
              title={tr('按当前线上策略、现有样本和最新阈值重新评测。')}
              onClick={() => void rerun(item)}
            >
              <Play size={15} />
              {tr('用此参数重评')}
            </button>
          )}
        </div>
      </header>
      {error && (
        <p role="alert" className="pc-error">
          {tr(error)}
        </p>
      )}
      {!item &&
        (data.error ? (
          <div className="pc-error" role="alert">
            {tr(data.error)}
            <button className="btn sm" onClick={data.retry}>
              {tr('重试')}
            </button>
          </div>
        ) : (
          <div className="panel pc-placeholder" role="status">
            {tr('读取实验记录…')}
          </div>
        ))}
      {item && (
        <>
          <section className="panel exp-overview">
            <div>
              <h2>
                <ListChecks size={17} />
                {tr('评测时的通过率')}
                <RunBadge report={item} />
                {(summary?.appliedAt || item.appliedAt) && <span className="tag green">{tr('已应用')}</span>}
              </h2>
              <PassRates report={item} />
              <div className="pc-flex">
                <span className="tag green">
                  {tr('改善')} {item.improved}
                </span>
                <span className={'tag ' + (item.regressed ? 'red' : '')}>
                  {tr('回退')} {item.regressed}
                </span>
                <span className="tag">
                  {tr('计划变化')} {item.changed}
                </span>
                <small>
                  {tr('样本版本')} · <code>{item.sampleVersion}</code>
                </small>
              </div>
              <Stats item={item} />
            </div>
            <div>
              <h2>{tr('当时的指标阈值')}</h2>
              <ExperimentChecks report={item} />
              <h2>{tr('策略差异')}</h2>
              <Differences state={state} baseline={item.baseline} candidate={item.candidate} />
              <small>{tr('这是当时的离线路由结果。重评会使用最新配置和样本，不会改写这份记录。')}</small>
              {item.parentId && all.some((r) => r.id === item.parentId && r.sampleVersion) && (
                <button className="op-link" onClick={() => pick(item.parentId!)}>
                  {tr('与上次实验对比')} <ArrowUpRight size={14} />
                </button>
              )}
            </div>
          </section>
          {archiveError && (
            <div className="pc-error" role="alert">
              {tr(archiveError)}
              <button className="btn sm" onClick={retry}>
                {tr('重试')}
              </button>
            </div>
          )}
          <section className="exp-choose">
            <h2>
              <GitCompareArrows size={17} />
              {tr('对照实验')}
            </h2>
            <select value={previous} aria-label={tr('选择对照实验')} onChange={(e) => pick(e.target.value)}>
              <option value="">{tr('本次线上与候选')}</option>
              {previous && !all.some((r) => r.id === previous) && (
                <option value={previous} disabled>
                  {tr('实验记录已过期')}
                </option>
              )}
              {all
                .filter((r) => r.id !== item.id && r.sampleVersion)
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {format(r.at)} · {reportTitle(r, tr)} · #{r.id.slice(0, 8)}
                  </option>
                ))}
            </select>
            {previous && (
              <button className="btn sm" onClick={() => pick('')}>
                {tr('清除对照')}
              </button>
            )}
          </section>
          {!previous ? (
            <Cases key={item.id} state={state} go={go} report={item} />
          ) : peer.report ? (
            <Paired key={previous} state={state} go={go} current={item} reference={peer.report} />
          ) : peer.error ? (
            <p className="pc-error" role="alert">
              {tr(peer.error)}
              <button className="btn sm" onClick={peer.retry}>
                {tr('重试')}
              </button>
            </p>
          ) : (
            <p role="status">{tr('读取实验记录…')}</p>
          )}
        </>
      )}
    </main>
  )
}
