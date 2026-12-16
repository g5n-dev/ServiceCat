import { LoaderCircle, Play } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { SandboxEvaluation } from '../sandbox'
import type { State } from '../shared'
import { emptySandbox, parseSandbox, SandboxPanel, type SandboxDraft } from './Sandbox'
import { useT } from './i18n'
import { api, Json, Modal } from './ui'
import './sandbox-evaluation.css'

export function SandboxEvaluationDialog({ state, close }: { state: State; close: () => void }) {
  const tr = useT()
  const [draft, setDraft] = useState<SandboxDraft | undefined>(emptySandbox)
  const [results, setResults] = useState<SandboxEvaluation[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error>()
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    body.current?.closest('dialog')?.scrollTo(0, 0)
  }, [results])

  async function run() {
    setError(undefined)
    setBusy(true)
    try {
      const sandbox = parseSandbox(draft)
      // Omitting sandbox would run and persist the official regression suite.
      if (!sandbox) throw new Error(tr('请先配置沙盒'))
      setResults(await api<SandboxEvaluation[]>('/evaluations/run', { sandbox }))
    } catch (err) {
      setError(err instanceof Error ? err : Error(tr('操作失败')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={tr('沙盒评估')} onClose={close} width={760}>
      <div ref={body} className="form sandbox-evaluation">
        <p className="muted">{tr('模拟运行全部用例，不调用真实服务，也不写入回归结果或版本记录。')}</p>
        {results ? <SandboxResults rows={results} state={state} back={() => setResults(undefined)} /> : null}
        <div hidden={!!results}>
          <SandboxPanel
            required
            issue={error}
            capabilities={state.capabilities}
            value={draft}
            disabled={busy}
            onChange={(value) => {
              setDraft(value)
              setError(undefined)
            }}
          />
          {error && (
            <p className="op-error" role="alert">
              {tr(error.message)}
            </p>
          )}
          <div className="foot">
            <button className="btn primary" disabled={busy || !state.evaluations.length} onClick={run}>
              {busy ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}
              {tr('运行沙盒评估')}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function SandboxResults({
  rows,
  state,
  back,
}: {
  rows: SandboxEvaluation[]
  state: State
  back: () => void
}) {
  const tr = useT()
  const [failures, setFailures] = useState(false)
  const passed = rows.filter((row) => row.passed).length
  const names = new Map(state.agents.map((a) => [a.id, a.name]))
  return (
    <>
      <div className="between">
        <h3 role="status">
          {tr('沙盒结果')} · {tr('通过')} {passed} / {rows.length}
        </h3>
        {passed < rows.length && (
          <label className="row">
            <input type="checkbox" checked={failures} onChange={(e) => setFailures(e.target.checked)} />
            {tr('仅看未通过')}
          </label>
        )}
        <button className="btn sm" onClick={back}>
          {tr('返回配置')}
        </button>
      </div>
      {rows
        .filter((row) => !failures || !row.passed)
        .map((row) => (
          <article className="panel" key={row.id}>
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
            {!row.steps.length && <small className="muted">{tr('仅检查意图路由')}</small>}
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
                {typeof step.result === 'string' ? (
                  <pre className="json">{step.result}</pre>
                ) : (
                  step.result !== undefined && <Json value={step.result} />
                )}
              </div>
            ))}
          </article>
        ))}
    </>
  )
}
