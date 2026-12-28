import { RangeInput } from './RangeInput'
import { useReportArchive } from './useReportArchive'
import { useRef, useState } from 'react'
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  FlaskConical,
  History,
  Play,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import type { Comparison, PolicyReport } from '../quality'
import type { Policy, State } from '../shared'
import { useT } from './i18n'
import { allTime, dateMatch, DateFields, PeriodFilter } from './DateFields'
import { useVisitState } from './navigation'
import { api, ApiError, Modal, toast, type PageProps } from './ui'
import './policy-comparison.css'

import {
  Cases,
  Stats,
  Differences,
  PassRates,
  changes,
  fields,
  difference,
  pct,
  useReportTime,
} from './PolicyResults'
import {
  ExperimentDetail,
  ExperimentChecks,
  RecentExperiments,
  RunBadge,
  reportTitle,
} from './ExperimentDetail'
export function PolicyEditor({
  split,
  state,
  candidate,
  set,
  busy,
  run,
  name,
  rename,
}: {
  split?: { percent: number; change: (percent: number) => void }
  state: State
  candidate: Policy
  set: (value: Policy) => void
  busy: boolean
  run: () => void
  name: string
  rename: (name: string) => void
}) {
  const tr = useT()
  const patch = (data: Partial<Policy>) => set({ ...candidate, ...data })
  const modified = difference(state.policy, candidate)
  const missing = candidate.agentId && !state.agents.some((a) => a.id === candidate.agentId)
  return (
    <form
      className="pc-editor panel"
      onSubmit={(e) => {
        e.preventDefault()
        run()
      }}
    >
      <header className="pc-bar">
        <h2>
          <SlidersHorizontal size={16} />
          {tr(split ? 'B 组候选策略' : '候选策略')}
        </h2>
        <button
          className="btn sm"
          type="button"
          disabled={busy || !modified.length}
          onClick={() => set(state.policy)}
        >
          <RotateCcw size={14} />
          {tr('重置')}
        </button>
      </header>
      <fieldset disabled={busy}>
        {split && (
          <label className="field">
            <span className="pc-bar">
              {tr('B 组分配比例')}
              <strong>{split.percent}%</strong>
            </span>
            <RangeInput
              min={10}
              max={90}
              step={1}
              aria-label={tr('B 组分配比例')}
              aria-valuetext={split.percent + '%'}
              value={split.percent}
              onChange={(e) => split.change(e.target.valueAsNumber)}
            />
          </label>
        )}
        <label className="field">
          {tr('实验名称')}
          <input
            value={name}
            maxLength={80}
            placeholder={tr('例如，降低查单误拦截')}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        <label className="field">
          {tr('生效范围')}
          <select
            value={candidate.agentId || ''}
            onChange={(e) => patch({ agentId: e.target.value || undefined })}
          >
            <option value="">{tr('全部智能体')}</option>
            {missing && (
              <option value={candidate.agentId} disabled>
                {tr('智能体已移除')}
              </option>
            )}
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="pc-bar">
            {tr('最低置信度')}
            <strong>{pct(candidate.minConfidence)}</strong>
          </span>
          <RangeInput
            min={0}
            max={1}
            step={0.01}
            aria-label={tr('最低置信度')}
            aria-valuetext={pct(candidate.minConfidence)}
            value={candidate.minConfidence}
            onChange={(e) => patch({ minConfidence: e.target.valueAsNumber })}
          />
        </label>
        <label className="field">
          {tr('审批方式')}
          <select
            value={candidate.approval}
            onChange={(e) => patch({ approval: e.target.value as Policy['approval'] })}
          >
            <option value="write">{tr('写入与风险操作')}</option>
            <option value="all">{tr('全部操作')}</option>
          </select>
        </label>
        <div className="pc-switches">
          {(['allowPredict', 'allowInterrupt'] as const).map((k) => (
            <label key={k}>
              <input
                type="checkbox"
                role="switch"
                checked={candidate[k]}
                onChange={(e) => patch({ [k]: e.target.checked })}
              />
              {tr(fields[k])}
            </label>
          ))}
        </div>
        {(
          [
            ['timeoutMs', 100, 120000],
            ['retries', 0, 5],
            ['maxConcurrent', 1, 100],
          ] as const
        ).map(([k, min, max]) => (
          <label className="pc-number" key={k}>
            <span>
              {tr(fields[k])}
              {k === 'timeoutMs' ? ' (ms)' : ''}
            </span>
            <input
              type="number"
              required
              min={min}
              max={max}
              aria-label={tr(fields[k])}
              value={Number.isNaN(candidate[k]) ? '' : candidate[k]}
              onChange={(e) => patch({ [k]: e.target.valueAsNumber })}
            />
          </label>
        ))}
      </fieldset>
      {missing && (
        <p className="pc-error" role="alert">
          {tr('请重新选择生效范围。')}
        </p>
      )}
      <button className="btn primary" disabled={busy || !!missing || (!!split && !modified.length)}>
        <Play size={15} />
        {tr(split ? '运行 A/B 实验' : '运行对比')}
      </button>
    </form>
  )
}

function ReportHistory({
  state,
  rerun,
  go,
  close,
}: {
  state: State
  go: PageProps['go']
  rerun: (policy: Policy, parent: PolicyReport) => void
  close: () => void
}) {
  const tr = useT()
  const format = useReportTime()
  const [q, search] = useVisitState('quality.history.query', '')
  const [filter, select] = useVisitState('quality.history.filter', '')
  const [period, changePeriod] = useVisitState('quality.history.period', allTime)
  const inPeriod = dateMatch(period)
  const [count, more] = useVisitState('quality.history.count', 20)
  const [active, expand] = useVisitState('quality.history.open', '')
  const archive = useReportArchive(state.policyReports)
  const items = archive.reports.filter(
    (r) =>
      inPeriod(r.at) &&
      [r.name || reportTitle(r, tr), r.operator, r.id, r.sampleVersion, format(r.at)]
        .join(' ')
        .toLowerCase()
        .includes(q.trim().toLowerCase()) &&
      (!filter ||
        (filter === 'regressed'
          ? r.regressed > 0
          : filter === 'blocked'
            ? r.checks?.some((c) => !c.passed)
            : filter === 'applied'
              ? !!r.appliedAt
              : filter === r.source)),
  )
  return (
    <Modal title={tr('评测历史')} onClose={close} width={720}>
      <p className="muted">{tr('查看当时结果可还原原始样本。重评使用当前配置和样本。')}</p>
      {archive.error && (
        <p role="alert" className="pc-error">
          {tr(archive.error)}
          <button className="btn sm" onClick={archive.retry}>
            {tr('重试')}
          </button>
        </p>
      )}
      <div className="exp-search">
        <input
          type="search"
          aria-label={tr('搜索实验')}
          placeholder={tr('实验名称、编号或操作人')}
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        <select value={filter} aria-label={tr('筛选实验')} onChange={(e) => select(e.target.value)}>
          <option value="">{tr('全部实验')}</option>
          <option value="regressed">{tr('有回退')}</option>
          <option value="blocked">{tr('指标未达标')}</option>
          <option value="manual">{tr('手动运行')}</option>
          <option value="scheduled">{tr('定时复测')}</option>
          <option value="applied">{tr('已应用')}</option>
        </select>
        <PeriodFilter label={tr('实验时段')} value={period} change={changePeriod} month />
      </div>
      <DateFields value={period} change={changePeriod} />
      <small className="exp-size">
        {tr('实验记录')} · {items.length} / {archive.reports.length} {archive.pending && tr('读取实验记录…')}
      </small>
      {!items.length && !archive.pending && <div className="empty">{tr('暂无评测记录')}</div>}
      {items.slice(0, count).map((item) => (
        <details
          className="pc-history"
          key={item.id}
          open={active === item.id}
          onToggle={(e) => {
            const opened = e.currentTarget.open
            expand((prev) => (opened ? item.id : prev === item.id ? '' : prev))
          }}
        >
          <summary>
            <span>
              <b>{reportTitle(item, tr)}</b>
              <small>
                {format(item.at)} · {item.operator} · #{item.id.slice(0, 8)}
              </small>
            </span>
            <span className="pc-flex">
              <RunBadge report={item} />
              {item.appliedAt && <span className="tag green">{tr('已应用')}</span>}
              <b>
                {item.live.passed} → {item.next.passed} / {item.total}
              </b>
              <ChevronDown size={16} />
            </span>
          </summary>
          {active === item.id && (
            <>
              <Differences {...item} state={state} />
              <Stats item={item} />
              <div className="pc-bar">
                <span className="muted">
                  {item.appliedAt ? tr('应用时间') + ' · ' + format(item.appliedAt) : ''}
                </span>
                {item.sampleVersion ? (
                  <button className="btn sm" onClick={() => go('quality', item.id, 'policy')}>
                    {tr('查看当时结果')}
                    <ArrowUpRight size={14} />
                  </button>
                ) : (
                  <small>{tr('旧版仅保存摘要')}</small>
                )}
                <button className="btn sm" onClick={() => rerun(item.candidate, item)}>
                  <Play size={14} />
                  {tr('用此参数重评')}
                </button>
              </div>
            </>
          )}
        </details>
      ))}
      {items.length > count && (
        <button className="btn sm pc-more" onClick={() => more(count + 20)}>
          {tr('加载更多')}
        </button>
      )}
    </Modal>
  )
}

export function PolicyComparison(props: PageProps) {
  return props.id ? <ExperimentDetail {...props} id={props.id} /> : <Workspace {...props} />
}
function Workspace({ state, go }: PageProps) {
  const tr = useT()
  const format = useReportTime()
  const [name, rename] = useVisitState('quality.name', '')
  const [from, source] = useVisitState('quality.parent', '')
  const [candidate, set] = useVisitState('quality.candidate', state.policy)
  const [report, result] = useVisitState<Comparison | undefined>('quality.report', undefined)
  const [applied, markApplied] = useVisitState('quality.applied', '')
  const [invalid, markInvalid] = useVisitState('quality.invalid', '')
  const [historyOpen, open] = useVisitState('quality.history.openModal', false)
  const [confirming, confirm] = useState(false)
  const modal = historyOpen ? 'history' : confirming ? 'confirm' : undefined
  function show(next?: 'history' | 'confirm') {
    open(next === 'history')
    confirm(next === 'confirm')
  }
  const [busy, pending] = useState<'run' | 'apply'>()
  const [error, fail] = useState('')
  const output = useRef<HTMLDivElement>(null)
  const changed = difference(state.policy, candidate).length
  const appliedNow =
    report &&
    (report.id === applied || state.policyReports?.some((item) => item.id === report.id && item.appliedAt))
  // A response can arrive before the SSE patch that lists the new report.
  const recent = state.policyReports || []
  const archived =
    report &&
    recent.length === 20 &&
    recent.at(-1)!.at >= report.at &&
    !recent.some((r) => r.id === report.id)
  const reason = !report
    ? ''
    : appliedNow
      ? '已应用并自动备份，可在版本发布中回滚。'
      : archived
        ? '此实验已归档，请用当前样本重新评测后再应用。'
        : invalid === report.id
          ? '报告已过期，请重新评测。'
          : difference(report.baseline, state.policy).length
            ? '线上策略已更新，请重新评测。'
            : difference(report.candidate, candidate).length
              ? '候选参数已更改，请重新评测。'
              : !report.total
                ? '没有可评测的用例，请先添加测试用例。'
                : report.next.passed !== report.total
                  ? '候选策略有未通过的用例，请检查明细。'
                  : report.checks?.some((c) => !c.passed)
                    ? '实验指标未达标，请检查阈值。'
                    : !changed
                      ? '候选参数与线上一致。'
                      : ''
  const reveal = () => requestAnimationFrame(() => output.current?.scrollIntoView({ block: 'start' }))
  async function compare(policy: Policy, parent?: PolicyReport) {
    if (busy) return
    pending('run')
    fail('')
    show(undefined)
    set(policy)
    const label = parent ? parent.name || '' : name.trim()
    const parentId = parent?.id || from || undefined
    rename(label)
    try {
      const next = await api<Comparison>(
        '/quality/compare',
        { policy, name: label || undefined, parentId },
        'POST',
        AbortSignal.timeout(30000),
      )
      result(next)
      source(next.id)
    } catch (e) {
      // Keep the candidate editable even if retention removed its origin.
      if (parentId && e instanceof ApiError && e.status === 404) source('')
      fail(e instanceof Error ? e.message : '操作失败')
    } finally {
      pending(undefined)
      reveal()
    }
  }
  async function apply() {
    if (!report || reason || busy) return
    pending('apply')
    fail('')
    try {
      const saved = await api<{ ok: boolean }>(
        '/quality/apply',
        { id: report.id },
        'POST',
        AbortSignal.timeout(30000),
      )
      if (!saved.ok) throw new Error('请求未收到完整响应，请重试')
      markApplied(report.id)
      toast('已应用候选策略并备份原配置')
    } catch (e) {
      if (e instanceof ApiError && [404, 409, 422].includes(e.status)) markInvalid(report.id)
      fail(e instanceof Error ? e.message : '操作失败')
    } finally {
      pending(undefined)
      show(undefined)
      reveal()
    }
  }
  return (
    <main className="page pc-page">
      <header className="page-head">
        <div>
          <h1>{tr('策略对比评测')}</h1>
          <p>{tr('用相同的测试用例和 Badcase 比较两套策略。评测不调用模型或执行实际任务。')}</p>
        </div>
        <div className="pc-flex">
          <button className="btn" disabled={!!busy} onClick={() => show('history')}>
            <History size={16} />
            {tr('评测历史')}
          </button>
          <button className="btn" onClick={() => go('quality', undefined, 'automation')}>
            {tr('质检自动化')}
            <ArrowUpRight size={15} />
          </button>
          <button className="btn" onClick={() => go('policies')}>
            {tr('策略管理')}
            <ArrowUpRight size={15} />
          </button>
        </div>
      </header>
      <div className="pc-layout">
        <PolicyEditor
          name={name}
          rename={rename}
          state={state}
          candidate={candidate}
          set={set}
          busy={!!busy}
          run={() => void compare(candidate)}
        />
        <div className="pc-results" ref={output} aria-busy={!!busy}>
          {error && (
            <div role="alert" className="pc-error">
              <CircleAlert size={16} />
              {tr(error)}
            </div>
          )}
          {busy === 'run' ? (
            <div className="panel pc-placeholder" role="status">
              <FlaskConical size={20} />
              {tr('正在对比两套策略…')}
            </div>
          ) : !report ? (
            <section className="panel pc-start">
              <div className="pc-bar">
                <h2>
                  <FlaskConical size={17} />
                  {tr('本次调整')}
                </h2>
                <span className="tag">
                  {changed} {tr('项变更')}
                </span>
              </div>
              <Differences baseline={state.policy} candidate={candidate} state={state} />
              <div className="pc-instructions">
                <h3>{tr('评测前检查')}</h3>
                <p>{tr('演算意图匹配、审批、拦截和工具调用。超时、重试和并发参数不会触发真实负载测试。')}</p>
                <p>{tr('应用时会重新校验线上策略与评测结果。全部用例通过后，系统先备份，再更新。')}</p>
              </div>
              <div className="pc-bar">
                <button className="btn sm" onClick={() => go('evaluations')}>
                  {tr('测试用例')} · {state.evaluations.length}
                  <ArrowUpRight size={14} />
                </button>
                <button className="btn sm" onClick={() => go('quality', undefined, 'cases')}>
                  {tr('Badcase 管理')}
                  <ArrowUpRight size={14} />
                </button>
              </div>
            </section>
          ) : (
            <>
              <section className="panel pc-summary">
                <header className="pc-bar">
                  <h2>
                    {report.name || tr('评测结果')}
                    <RunBadge report={report} />
                  </h2>
                  <button className="btn sm" onClick={() => go('quality', report.id, 'policy')}>
                    {tr('打开实验详情')}
                    <ArrowUpRight size={14} />
                  </button>
                  <small>
                    {report.operator} · {format(report.at)}
                  </small>
                </header>
                <PassRates report={report} />
                <div className="pc-gains">
                  {(['improved', 'regressed', 'changed'] as const).map((k) => (
                    <div key={k}>
                      <span>{tr(changes[k])}</span>
                      <strong
                        className={
                          report[k] && k === 'regressed'
                            ? 'pc-negative'
                            : report[k] && k === 'improved'
                              ? 'pc-positive'
                              : ''
                        }
                      >
                        {report[k]}
                      </strong>
                    </div>
                  ))}
                </div>
                <ExperimentChecks report={report} />
                <Stats item={report} />
                <Differences {...report} state={state} />
                <div className="pc-bar pc-safe">
                  <p role="status">
                    {appliedNow ? (
                      <CheckCircle2 size={16} />
                    ) : reason ? (
                      <CircleAlert size={16} />
                    ) : (
                      <ShieldCheck size={16} />
                    )}
                    {tr(
                      reason ||
                        (state.release?.config.enabled
                          ? '下一步检查上线门禁，操作不会直接修改线上策略。'
                          : '全部用例已通过，应用前会再次校验。'),
                    )}
                  </p>
                  {appliedNow ? (
                    <button className="btn sm" onClick={() => go('deployment')}>
                      {tr('版本与回滚')}
                      <ArrowUpRight size={14} />
                    </button>
                  ) : state.release?.config.enabled ? (
                    <button
                      className="btn primary"
                      disabled={!!busy || !!difference(report.candidate, candidate).length}
                      onClick={() => go('policies', report.id, 'release')}
                    >
                      {tr('检查上线门禁')}
                      <ArrowUpRight size={14} />
                    </button>
                  ) : !report.total ? (
                    <button className="btn" onClick={() => go('evaluations')}>
                      {tr('新增用例')}
                    </button>
                  ) : (
                    <button
                      className="btn primary"
                      disabled={!!busy || !!reason}
                      onClick={() => show('confirm')}
                    >
                      {tr('应用候选策略')}
                    </button>
                  )}
                </div>
              </section>
              {report.total > 0 && <Cases key={report.id} state={state} go={go} report={report} />}
            </>
          )}
          {!report && !busy && <RecentExperiments state={state} go={go} history={() => show('history')} />}
        </div>
      </div>
      {modal === 'history' && (
        <ReportHistory state={state} go={go} rerun={compare} close={() => show(undefined)} />
      )}
      {modal === 'confirm' && report && !state.release?.config.enabled && (
        <Modal
          title={tr('确认应用候选策略')}
          onClose={() => {
            if (!busy) show(undefined)
          }}
        >
          <div className="pc-confirm">
            <p>{tr('系统将重新评测这份报告。校验通过后会保存当前版本，候选策略随即生效。')}</p>
            <Differences {...report} state={state} />
            <p className="muted">
              {tr('评测时间')} · {format(report.at)} · {report.next.passed} / {report.total}
            </p>
            {reason && <p role="alert">{tr(reason)}</p>}
            <footer className="pc-flex">
              <button className="btn" disabled={!!busy} onClick={() => show(undefined)}>
                {tr('取消')}
              </button>
              <button className="btn primary" disabled={!!busy || !!reason} onClick={apply}>
                {tr(busy ? '正在校验…' : '确认应用')}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </main>
  )
}
