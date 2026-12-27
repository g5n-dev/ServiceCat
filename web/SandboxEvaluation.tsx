import { EvaluationSource } from './EvaluationSource'
import { ChevronLeft, ChevronRight, CornerDownLeft, Download, Play, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SandboxEvaluation } from '../sandbox'
import type { State } from '../shared'
import { emptySandbox, SandboxPanel, type SandboxDraft } from './Sandbox'
import { useSandboxRun } from './useSandboxRun'
import { useT } from './i18n'
import { Json, Modal } from './ui'
import { downloadReport, evaluationReport } from './evaluationReport'
import './sandbox-evaluation.css'

export function SandboxEvaluationDialog({ state, close }: { state: State; close: () => void }) {
  const tr = useT()
  const [draft, setDraft] = useState<SandboxDraft | undefined>(emptySandbox)
  const revision = state.workspaceHistory?.[0]?.seq ?? 0
  const scope = useMemo(
    () =>
      JSON.stringify([
        revision,
        state.evaluationVersion ??
          state.evaluations.map(({ id, text, expected, agentId, origin }) => [
            id,
            text,
            expected,
            agentId,
            origin,
          ]),
      ]),
    [revision, state.evaluationVersion, state.evaluations],
  )
  const trial = useSandboxRun<SandboxEvaluation[]>(scope, state.events, 30000)
  const { result: results, busy, error } = trial
  const body = useRef<HTMLDivElement>(null)
  const [progress, setProgress] = useState<number>()
  const [baseline, capture] = useState<State['sessions']>()
  useEffect(() => {
    if (!busy && !results) capture(undefined)
  }, [busy, results])
  const hadReport = useRef(false)
  useEffect(() => {
    body.current?.closest('dialog')?.scrollTo(0, 0)
    if (!results && hadReport.current)
      body.current?.querySelector<HTMLElement>('.sandbox-panel :is(select,textarea):enabled')?.focus()
    hadReport.current = !!results
  }, [results])

  function run() {
    setProgress(undefined)
    capture(state.sessions)
    return trial.run(draft, (sandbox, signal, onHeaders) =>
      evaluationReport(state.evaluations, { sandbox, signal, onHeaders }, setProgress),
    )
  }

  return (
    <Modal title={tr('沙盒评估')} onClose={close} width={760}>
      <div ref={body} className="form sandbox-evaluation">
        <p className="muted">{tr('模拟运行全部用例，不调用真实服务，也不写入回归结果或版本记录。')}</p>
        {results ? (
          <SandboxResults baseline={baseline} rows={results} state={state} back={trial.reset} />
        ) : null}
        <div hidden={!!results}>
          <SandboxPanel
            required
            issue={error}
            capabilities={state.capabilities}
            value={draft}
            disabled={busy}
            onChange={(value) => {
              setDraft(value)
              trial.reset()
            }}
          />
          {error && (
            <p className="op-error" role="alert">
              {tr(error.message)}
            </p>
          )}
          {trial.stale && (
            <p role="status">
              {tr(
                trial.stale === 'knowledge' ? '知识库已更新，请重新运行。' : '配置或用例已变化，请重新运行。',
              )}
            </p>
          )}
          {trial.stopped && <p role="status">{tr('已停止')}</p>}
          <div className="foot">
            {busy && (
              <small role="status">
                {progress === undefined ? tr('正在评估') : tr('接收评测报告') + ' ' + progress + '%'}
              </small>
            )}
            <button
              className="btn primary"
              disabled={!busy && !state.evaluations.length}
              onClick={busy ? trial.stop : run}
            >
              {busy ? <Square size={15} /> : <Play size={15} />}
              {tr(busy ? '停止' : '运行沙盒评估')}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

const pageSize = 20

function SandboxResults({
  baseline,
  rows,
  state,
  back,
}: {
  baseline?: State['sessions']
  rows: SandboxEvaluation[]
  state: State
  back: () => void
}) {
  const tr = useT()
  const [failures, setFailures] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const field = useRef<HTMLInputElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const passed = useMemo(() => rows.filter((row) => row.passed).length, [rows])
  const names = useMemo(() => new Map(state.agents.map((a) => [a.id, a.name])), [state.agents])
  const query = search.trim().toLowerCase()
  // Search the entire report, but never stringify mock bodies to build a search index.
  const matches = useMemo(() => {
    if (!query && !failures) return rows
    const includes = (value?: string) => value?.toLowerCase().includes(query)
    return rows.filter((row) => {
      if (failures && row.passed) return false
      return (
        !query ||
        [row.text, row.id, row.expected, row.actual, row.agentId, names.get(row.agentId)].some(includes) ||
        (row.origin?.kind === 'turn' && (includes(row.origin.sessionId) || includes(row.origin.messageId))) ||
        (row.contextError && includes(tr(row.contextError))) ||
        (row.blockedReason && includes(tr(row.blockedReason))) ||
        row.steps.some(
          (step) =>
            includes(step.capabilityId) ||
            (step.capabilityId === '$model' && includes(tr('模型回复'))) ||
            (step.error && includes(tr(step.error))),
        )
      )
    })
  }, [rows, names, query, failures, tr])
  const pages = Math.ceil(matches.length / pageSize)
  const start = (page - 1) * pageSize
  const end = Math.min(start + pageSize, matches.length)
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
  }, [])
  function move(next: number, keepFocus = false) {
    setPage(next)
    heading.current?.closest('dialog')?.scrollTo(0, 0)
    // Retain focus for repeated keyboard paging unless the control disappears
    // or becomes disabled at the end of the result set.
    if (!keepFocus || next === 1 || next === pages) heading.current?.focus({ preventScroll: true })
  }
  function filter(text: string, failed: boolean) {
    setSearch(text)
    setFailures(failed)
    setPage(1)
  }
  return (
    <>
      <div className="between">
        <h3 role="status" ref={heading} tabIndex={-1}>
          {tr('沙盒结果')} · {tr('通过')} {passed} / {rows.length}
        </h3>
        {passed < rows.length && (
          <label className="row">
            <input type="checkbox" checked={failures} onChange={(e) => filter(search, e.target.checked)} />
            {tr('仅看未通过')}
          </label>
        )}
        <button className="btn sm" onClick={() => downloadReport(rows, 'sandbox')}>
          <Download size={14} />
          {tr('下载完整报告')}
        </button>
        <button className="btn sm" onClick={back}>
          {tr('返回配置')}
        </button>
      </div>
      {rows.length > pageSize && (
        <>
          <input
            type="search"
            ref={field}
            aria-label={tr('筛选沙盒结果')}
            placeholder={tr('用例、意图、智能体、能力或错误')}
            value={search}
            onChange={(e) => filter(e.target.value, failures)}
          />
          {!matches.length ? (
            <div className="between">
              <span role="status">{tr('没有匹配的用例')}</span>
              <button
                className="btn sm"
                onClick={() => {
                  filter('', false)
                  field.current?.focus()
                }}
              >
                {tr('重置筛选')}
              </button>
            </div>
          ) : (
            <nav className="between sandbox-pager" aria-label={tr('沙盒结果分页')}>
              <span role="status">
                {start + 1}–{end} / {matches.length}
              </span>
              {pages > 1 && (
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault()
                    move(Number(new FormData(e.currentTarget).get('page')))
                  }}
                >
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr('上一页')}
                    disabled={page === 1}
                    onClick={() => move(page - 1, true)}
                  >
                    <ChevronLeft size={17} />
                  </button>
                  <input
                    key={page + ':' + search + ':' + failures}
                    name="page"
                    type="number"
                    required
                    min={1}
                    max={pages}
                    defaultValue={page}
                    aria-label={tr('结果页码')}
                  />
                  <span>/ {pages}</span>
                  <button
                    type="submit"
                    className="icon-btn"
                    aria-label={tr('跳转至该页')}
                    title={tr('跳转至该页')}
                  >
                    <CornerDownLeft size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr('下一页')}
                    disabled={page === pages}
                    onClick={() => move(page + 1, true)}
                  >
                    <ChevronRight size={17} />
                  </button>
                </form>
              )}
            </nav>
          )}
        </>
      )}
      {matches.slice(start, end).map((row) => (
        <article className="panel" aria-label={row.text} key={row.id}>
          <div className="between">
            <strong>{row.text}</strong>
            <span className={'tag ' + (row.passed ? 'green' : 'red')}>
              {row.passed ? tr('已通过') : tr('未通过')}
            </span>
          </div>
          <div className="sandbox-route">
            <span>{names.get(row.agentId) || tr('智能体已移除')}</span>
            <span>
              {tr('预期意图')} <code>{row.expected}</code>
            </span>
            <span>
              {tr('识别结果')} <code>{row.actual || '–'}</code>
            </span>
          </div>
          {row.contextError ? (
            <p className="danger">{tr(row.contextError)}</p>
          ) : row.contextCount !== undefined ? (
            <small className="muted">
              {tr('带入前文')} {row.contextCount} {tr('轮')}
            </small>
          ) : row.origin?.kind === 'turn' ? (
            <small className="muted">{tr('独立单轮验证')}</small>
          ) : null}
          {!row.contextError && row.contextCount !== undefined && (
            <EvaluationSource
              row={row}
              sessions={state.sessions}
              baseline={baseline}
              contextCount={row.contextCount}
            />
          )}
          {row.blockedReason && <p className="danger">{tr(row.blockedReason)}</p>}
          {!row.contextError && !row.blockedReason && !row.steps.length && (
            <small className="muted">{tr('仅检查意图路由')}</small>
          )}
          {row.steps.map((step, index) => (
            <div key={index} className="sandbox-evaluation-step">
              <div className="between">
                <code>
                  {index + 1}. {step.capabilityId === '$model' ? tr('模型回复') : step.capabilityId}
                </code>
                {step.status === 'simulated' ? (
                  <span className="tag green">{tr('已模拟')}</span>
                ) : step.status === 'skipped' ? (
                  <span className="tag orange">{tr('缺少模拟结果')}</span>
                ) : (
                  <span className="tag red">{tr('模拟失败')}</span>
                )}
              </div>
              {step.error && <p className="danger">{tr(step.error)}</p>}
              {step.result !== undefined && <MockResult value={step.result} />}
            </div>
          ))}
        </article>
      ))}
    </>
  )
}

function MockResult({ value }: { value: unknown }) {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const large = useMemo(
    () => (typeof value === 'string' ? value : JSON.stringify(value)).length > 1024,
    [value],
  )
  return (
    <>
      {large && (
        <button className="btn sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {tr(open ? '收起模拟返回' : '展开模拟返回')}
        </button>
      )}
      {(!large || open) &&
        (typeof value === 'string' ? <pre className="json">{value}</pre> : <Json value={value} />)}
    </>
  )
}
