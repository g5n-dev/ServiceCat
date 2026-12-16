import { useEffect, useState } from 'react'
import { ChartNoAxesCombined, Plus, ArrowUpRight } from 'lucide-react'
import type { Comparison } from '../quality'
import { api, type PageProps } from './ui'
import { seedVisitState, useVisitState, visit } from './navigation'
import { useT } from './i18n'
import { PolicyEditor } from './PolicyComparison'
import { useReportArchive } from './useReportArchive'
import { reportTitle } from './ExperimentDetail'
import { Differences, useReportTime } from './PolicyResults'
import { ABResults } from './ABResults'
import './policy-comparison.css'
import './ab-experiment.css'

export default function ABExperiment({ state, go, id }: PageProps) {
  const tr = useT()
  const format = useReportTime()
  const archive = useReportArchive(state.policyReports)
  const previous = archive.reports.filter((r) => r.ab)
  const [report, load] = useState<Comparison>()
  const [candidate, set] = useVisitState('ab.candidate', state.policy)
  const [percent, change] = useVisitState('ab.percent', 50)
  const [name, rename] = useVisitState('ab.name', '')
  const [parentId, detach] = useVisitState<string | undefined>('ab.parent', undefined)
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    fail('')
    api<Comparison>(
      '/quality/reports/' + encodeURIComponent(id),
      undefined,
      'GET',
      AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
    )
      .then((value) => {
        if (controller.signal.aborted) return
        if (!value.ab || !value.rows.every((r) => r.arm === 'A' || r.arm === 'B'))
          throw Error('此报告没有 A/B 分组记录。')
        load(value)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => controller.abort()
  }, [id, attempt])
  const published = state.workspaceHistory?.find((v) => v.reportId === id && !!id)
  async function run() {
    if (busy || id) return
    const active = visit()?.key
    wait(true)
    fail('')
    try {
      const result = await api<Comparison>(
        '/quality/compare',
        { policy: candidate, name: name.trim() || undefined, abPercent: percent, parentId },
        'POST',
        AbortSignal.timeout(30000),
      )
      if (active && active === visit()?.key) go('quality', result.id, 'ab')
    } catch (e) {
      if ((e as { status?: number }).status === 404) detach(undefined)
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return (
    <div className="page pc-page ab-page">
      <header className="page-head">
        <div>
          <h1>{tr('A/B 实验')}</h1>
          <p>{tr('按会话或原话分组，离线回放已标注样本。不会切换线上流量。')}</p>
        </div>
        <div className="pc-flex">
          {id && (
            <button className="btn" onClick={() => go('quality', undefined, 'ab')}>
              <Plus size={15} />
              {tr('新建实验')}
            </button>
          )}
          <button className="btn" onClick={() => go('quality', undefined, 'metrics')}>
            <ChartNoAxesCombined size={15} />
            {tr('指标观测')}
          </button>
        </div>
      </header>
      <div className="pc-layout">
        <div className="pc-results">
          {!id && (
            <PolicyEditor
              {...{ state, candidate, set, busy, name, rename, run }}
              split={{ percent, change }}
            />
          )}
          {report && (
            <section className="panel pc-start ab-summary">
              <h2>{reportTitle(report, tr)}</h2>
              <small>
                {format(report.at)} · {report.operator}
              </small>
              <p>
                {tr('样本版本')} · {report.sampleVersion}
                {report.workspaceVersion != null && (
                  <>
                    {' '}
                    · {tr('工作区基线')} #{report.workspaceVersion}
                  </>
                )}
                {report.baselineRevision != null && (
                  <>
                    {' '}
                    · {tr('策略修订')} #{report.baselineRevision}
                  </>
                )}
                {report.candidate.agentId && report.scopeSamples != null && (
                  <>
                    {' '}
                    · {tr('目标智能体样本')} {report.scopeSamples}
                  </>
                )}
              </p>
              {published && (
                <button className="btn sm" onClick={() => go('deployment', String(published.seq), 'history')}>
                  {tr('发布版本管理')} #{published.seq}
                  <ArrowUpRight size={14} />
                </button>
              )}
              {report.candidate.agentId && report.scopeSamples === 0 && (
                <p role="alert">{tr('目标智能体没有标注样本，请补充后重新评测。')}</p>
              )}
              <Differences baseline={report.baseline} candidate={report.candidate} state={state} />
              <p>{tr('上线门禁仍检查全部样本。')}</p>
              <button
                className="btn"
                onClick={() => {
                  go('quality', undefined, 'ab')
                  seedVisitState('ab.candidate', report.candidate)
                  seedVisitState('ab.parent', report.id)
                  seedVisitState('ab.percent', report.ab!.percent)
                  seedVisitState('ab.name', report.name || '')
                }}
              >
                {tr('带入参数重评')}
              </button>
              <button className="btn" onClick={() => go('quality', id, 'policy')}>
                {tr('查看全量对比')}
                <ArrowUpRight size={14} />
              </button>
            </section>
          )}
        </div>
        <div className="pc-results">
          {error && (
            <div className="pc-error" role="alert">
              {tr(error)}{' '}
              {id && (
                <button className="btn sm" onClick={() => retry((n) => n + 1)}>
                  {tr('重试')}
                </button>
              )}
            </div>
          )}
          {report ? (
            <ABResults report={report} go={go} />
          ) : !id ? (
            <section className="panel pc-start ab-summary">
              <h2>{tr('实验设计')}</h2>
              <div className="ab-groups">
                <div>
                  <b>{tr('A 组 · 当前策略')}</b>
                  <strong>{100 - percent}%</strong>
                </div>
                <div>
                  <b>{tr('B 组 · 候选策略')}</b>
                  <strong>{percent}%</strong>
                </div>
              </div>
              <p>
                {tr(
                  '修改至少一个策略参数。相同会话固定在同一组，无会话时按智能体与原话归组。比例按组分配，样本数可能不同。',
                )}
              </p>
              <p>{tr('只比较路由结果、审批和计划调用，无法测量真实转化或模型延迟。')}</p>
            </section>
          ) : (
            !error && <p role="status">{tr('读取实验记录…')}</p>
          )}
          <section className="panel pc-start ab-summary">
            <h2>
              {tr('分组实验记录')} · {previous.length}
            </h2>
            {archive.error && (
              <button className="btn" onClick={archive.retry}>
                {tr('重试')}
              </button>
            )}
            {!archive.pending && !archive.error && !previous.length && (
              <p>{tr('运行后会在这里保存分组和指标。')}</p>
            )}
            <div className="ab-history">
              {previous.map((r) => (
                <button
                  key={r.id}
                  aria-current={r.id === id ? 'true' : undefined}
                  onClick={() => go('quality', r.id, 'ab')}
                >
                  <b>{reportTitle(r, tr)}</b>
                  <span>
                    {format(r.at)} · B {r.ab!.percent}%
                  </span>
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
